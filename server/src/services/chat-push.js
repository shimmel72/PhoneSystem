import { db } from '../db/index.js';
import { chatOn, whoHears } from './chat.js';
import { isAtPage, onDnd } from './presence.js';
import { notifyInstalls } from './push-provider.js';

/**
 * Telling somebody on their phone that there is a message in team chat.
 *
 * It says who wrote, or in which channel, and never a word of what: it goes
 * through Apple or Google, and is shown on a phone that may be lying on a desk.
 *
 * It is a convenience beside the page and nothing waits for it. Whatever goes
 * wrong here is in the log, and the message is where it always was.
 */

/** Time to read it on the page first. */
const READ_FIRST_MS = Number(process.env.CHAT_PUSH_WAIT_MS ?? 5000);
/** Ten short messages in a row are one notice. */
const ONCE_MS = 60_000;

/** Person and conversation -> the last notice: when, and of which message. */
const told = new Map();

/** Called once for each message, by the server it was sent to, after it is stored. */
export function pushSoon(messageId) {
  setTimeout(() => {
    pushNow(messageId).catch((err) => console.error(`[chat] could not tell phones of a message: ${err.message}`));
  }, READ_FIRST_MS).unref();
}

export async function pushNow(messageId) {
  // Everything is asked again: in the meantime it may have been read or taken
  // back, somebody may have left, and chat may have been turned off.
  const message = db.prepare("SELECT * FROM chat_messages WHERE id = ? AND kind = 'text' AND deleted_at IS NULL").get(messageId);
  if (!message) return 0;
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(message.tenant_id);
  if (!chatOn(tenant) || !tenant.chat_phone_notices || !['active', 'trial'].includes(tenant.status)) return 0;
  const conversation = db.prepare('SELECT * FROM chat_conversations WHERE id = ?').get(message.conversation_id);
  const quiet = onDnd(tenant.id);
  const now = Date.now();
  for (const [key, was] of told) if (now - was.at > ONCE_MS) told.delete(key);

  const hear = whoHears(conversation, message).filter((p) => {
    if (p.last_read_id >= message.id || !p.can_chat || quiet.has(p.user_id) || isAtPage(p.user_id, tenant.id)) return false;
    const was = told.get(`${p.user_id}:${conversation.id}`);
    // Unless they have read that one since: then this is news again.
    return !was || p.last_read_id >= was.id;
  });
  await Promise.all(
    hear.map(async (p) => {
      const key = `${p.user_id}:${conversation.id}`;
      const mark = { at: now, id: message.id };
      told.set(key, mark);
      const { tokens } = await notifyInstalls({ personId: p.user_id, tenantId: tenant.id, notification: notice(conversation, message, p) });
      if (!tokens && told.get(key) === mark) told.delete(key);
    }),
  );
  return hear.length;
}

function notice(conversation, message, person) {
  const author = message.author_name || 'Somebody';
  const channel = conversation.kind === 'channel';
  return {
    type: 'chat_message',
    title: channel ? `#${conversation.name}` : author,
    body: channel ? `${author} mentioned ${person.by_name ? 'you' : 'everyone'}` : 'New message',
    conversation_id: String(conversation.id),
    message_id: String(message.id),
  };
}
