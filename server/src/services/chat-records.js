import { db } from '../db/index.js';
import { openWords } from '../lib/chat-words.js';
import { HttpError } from '../lib/http.js';
import { inOneGo } from './chat.js';
import { idsOn, markRemoved, takeOffDisk } from './chat-files.js';
import { HELD } from './chat-retention.js';

/**
 * What an account's administrator can do about messages they cannot read:
 * keep them (a legal hold), and have what one person wrote taken away.
 * Copies are in services/chat-export.js.
 *
 * Nothing here answers with a word somebody wrote, nor says that a private
 * conversation exists to an administrator who is not in it.
 */

/** Everybody who was ever in a conversation here, the ones whose login is gone too. */
export function peopleOfRecord(tenantId) {
  return db
    .prepare(
      `SELECT p.id, coalesce(u.name, p.name) AS name, coalesce(u.email, '') AS email, u.id IS NULL AS gone
         FROM (SELECT person_id AS id, max(name) AS name FROM (
                 SELECT person_id, name FROM chat_periods WHERE tenant_id = @tenant
                 UNION ALL SELECT DISTINCT author_id, author_name FROM chat_messages WHERE tenant_id = @tenant AND author_id IS NOT NULL
               ) GROUP BY person_id) p
         LEFT JOIN users u ON u.id = p.id AND u.tenant_id = @tenant
        ORDER BY gone, name COLLATE NOCASE`,
    )
    .all({ tenant: tenantId })
    .map((p) => ({ ...p, name: p.name || 'Somebody', gone: Boolean(p.gone) }));
}

/** The conversations an administrator can point at: those they are in, and channels anybody can join. The platform's staff are told of none. */
export function conversationsOfRecord(tenantId, user) {
  if (user.is_staff) return [];
  return db
    .prepare(
      `SELECT c.id, c.kind, c.name,
              (SELECT group_concat(n, ', ') FROM (SELECT u.name AS n FROM chat_members m JOIN users u ON u.id = m.user_id
                WHERE m.conversation_id = c.id AND m.user_id <> @user ORDER BY u.name LIMIT 5)) AS others
         FROM chat_conversations c
        WHERE c.tenant_id = @tenant AND ((c.kind = 'channel' AND c.is_private = 0)
              OR EXISTS (SELECT 1 FROM chat_members m WHERE m.conversation_id = c.id AND m.user_id = @user AND m.left_at IS NULL))
        ORDER BY c.kind = 'channel' DESC, c.name COLLATE NOCASE, others`,
    )
    .all({ tenant: tenantId, user: user.id })
    .map((c) => ({ id: c.id, title: `${c.kind === 'channel' ? '#' : ''}${c.name || c.others || 'A conversation'}` }));
}

/** Checks that what a hold or a copy is about is there, and on this account. */
export function assertScope(tenantId, user, scope, ids) {
  if (scope === 'account') return [];
  const there = new Set((scope === 'conversation' ? conversationsOfRecord(tenantId, user) : peopleOfRecord(tenantId)).map((x) => x.id));
  const wanted = [...new Set(ids)];
  if (!wanted.length || wanted.some((id) => !there.has(id))) {
    throw new HttpError(422, scope === 'conversation' ? 'Choose a conversation from the list.' : 'Choose somebody from the list.');
  }
  return wanted;
}

// --------------------------------------------------------------- holds ---

/** Whoever looks at them, and what a hold says to them. */
function holdShown(h, user, people, conversations) {
  const theirs = Boolean(user.is_staff) === Boolean(h.by_platform);
  const what = h.scope === 'account' ? 'Everything on the account'
    : h.scope === 'person' ? `What ${people.get(h.ref_id) ?? 'somebody'} wrote or could read`
      : conversations.get(h.ref_id) ?? 'One conversation';
  return {
    id: h.id,
    scope: h.scope,
    what,
    // A phone company told by a court to keep something may not be free to say why.
    reason: theirs ? h.reason : '',
    by_platform: Boolean(h.by_platform),
    placed_by: theirs ? h.placed_by : h.by_platform ? 'your phone company' : h.placed_by,
    placed_at: h.placed_at,
    released_at: h.released_at,
    released_by: theirs ? h.released_by : '',
    can_release: theirs && !h.released_at,
  };
}

export function holdsOf(tenantId, user) {
  const people = new Map(peopleOfRecord(tenantId).map((p) => [p.id, p.name]));
  const conversations = new Map(conversationsOfRecord(tenantId, user).map((c) => [c.id, c.title]));
  return db
    .prepare("SELECT * FROM chat_holds WHERE tenant_id = ? AND (released_at IS NULL OR released_at > datetime('now', '-90 days')) ORDER BY released_at IS NOT NULL, id DESC")
    .all(tenantId)
    .map((h) => holdShown(h, user, people, conversations));
}

export function placeHold(tenantId, user, { scope, ref_id: ref, reason }) {
  const [id = 0] = assertScope(tenantId, user, scope, ref ? [ref] : []);
  const platform = Number(Boolean(user.is_staff));
  if (db.prepare('SELECT 1 FROM chat_holds WHERE tenant_id = ? AND scope = ? AND ref_id = ? AND by_platform = ? AND released_at IS NULL').get(tenantId, scope, id, platform)) {
    throw new HttpError(409, 'There is a hold on that already.');
  }
  return Number(
    db
      .prepare('INSERT INTO chat_holds (tenant_id, scope, ref_id, reason, by_platform, placed_by) VALUES (?, ?, ?, ?, ?, ?)')
      .run(tenantId, scope, id, reason, platform, user.email).lastInsertRowid,
  );
}

export function releaseHold(tenantId, user, holdId) {
  const hold = db.prepare('SELECT * FROM chat_holds WHERE id = ? AND tenant_id = ?').get(Number(holdId), tenantId);
  if (!hold) throw new HttpError(404, 'There is no such hold.');
  if (hold.released_at) throw new HttpError(409, 'This hold was released already.');
  if (Boolean(hold.by_platform) !== Boolean(user.is_staff)) {
    throw new HttpError(403, hold.by_platform ? 'Your phone company placed this hold, and only they can release it.' : 'The account placed this hold, and only its administrator can release it.');
  }
  db.prepare("UPDATE chat_holds SET released_at = datetime('now'), released_by = ? WHERE id = ?").run(user.email, hold.id);
  return hold;
}

// ------------------------------------------------- taking a person's words away ---

export function personOfRecord(tenantId, personId) {
  const person = peopleOfRecord(tenantId).find((p) => p.id === Number(personId));
  if (!person) throw new HttpError(404, 'There is nobody of that number in chat here.');
  return person;
}

/** What erasing somebody would take, and what a hold keeps back. */
export const writtenBy = (tenantId, personId) =>
  db
    .prepare(
      `SELECT count(*) AS messages, coalesce(sum(held), 0) AS held FROM (
         SELECT ${HELD} AS held FROM chat_messages x WHERE x.tenant_id = ? AND x.author_id = ? AND x.kind = 'text' AND (x.deleted_at IS NULL OR x.author_name <> ''))`,
    )
    .get(tenantId, Number(personId));

const letters = /[\p{L}\p{N}]/u;
/** Whether a line says somebody's name, as a word of its own. */
function names(line, name) {
  for (let at = line.indexOf(name); at >= 0; at = line.indexOf(name, at + 1)) {
    if (!letters.test(line[at - 1] ?? '') && !letters.test(line[at + name.length] ?? '')) return true;
  }
  return false;
}

/**
 * Every name somebody has had here: the one their login has now, the ones it had
 * when they were put in a conversation, and the ones they wrote under. A login
 * is renamed after a marriage or a typing mistake, and the lines the page wrote
 * say the name of that day.
 */
function namesOf(tenantId, personId) {
  const all = db
    .prepare(
      `SELECT name FROM users WHERE id = @person AND tenant_id = @tenant
       UNION SELECT name FROM chat_periods WHERE tenant_id = @tenant AND person_id = @person
       UNION SELECT author_name FROM chat_messages WHERE tenant_id = @tenant AND author_id = @person`,
    )
    .all({ tenant: tenantId, person: personId })
    .map((r) => String(r.name ?? '').trim());
  return [...new Set(all)].filter((n) => n && n !== 'Somebody');
}

/** No hold that a person's being in a conversation may matter to, or did until a day ago. */
const NO_HOLD_ON_PERIOD = `NOT EXISTS (SELECT 1 FROM chat_holds h WHERE h.tenant_id = chat_periods.tenant_id
  AND (h.released_at IS NULL OR h.released_at > datetime('now', '-1 day')) AND (h.scope <> 'person' OR h.ref_id = chat_periods.person_id))`;

/**
 * Takes away everything one person wrote: the words, the files, their name on
 * it, their reactions, and the lines the page wrote about them ("Ann added Pat"),
 * under every name they have had. What a hold
 * covers stays as it is and is counted. What others wrote is theirs, and stays,
 * also where it says the name.
 */
export function eraseWords(tenantId, personId, byId) {
  const person = personOfRecord(tenantId, personId);
  let files = [];
  const done = inOneGo((tellOf) => {
    // Before anything is emptied: the messages carry some of them.
    const called = namesOf(tenantId, person.id);
    const theirs = db.prepare(`SELECT x.id, x.kind, x.conversation_id, ${HELD} AS held FROM chat_messages x WHERE x.tenant_id = ? AND x.author_id = ?`).all(tenantId, person.id);
    const touched = new Set();
    const empty = db.prepare(
      `UPDATE chat_messages SET body = '', user_id = NULL, author_id = NULL, author_name = '', client_key = '',
              deleted_at = coalesce(deleted_at, datetime('now')), deleted_by = coalesce(deleted_by, ?) WHERE id = ?`,
    );
    const gone = db.prepare('DELETE FROM chat_messages WHERE id = ?');
    const of = ['chat_versions', 'chat_mentions', 'chat_reactions'].map((table) => db.prepare(`DELETE FROM ${table} WHERE message_id = ?`));
    let messages = 0;
    for (const m of theirs) {
      if (m.held) continue;
      touched.add(m.conversation_id);
      if (m.kind !== 'text') {
        gone.run(m.id);
        continue;
      }
      const on = idsOn([m.id]);
      markRemoved(on);
      files = files.concat(on);
      for (const each of of) each.run(m.id);
      empty.run(byId, m.id);
      messages += 1;
    }
    // Lines the page wrote about them, by whoever did it.
    const about = db
      .prepare(
        `SELECT x.id, x.conversation_id, x.body FROM chat_messages x
          WHERE x.tenant_id = ? AND x.kind <> 'text' AND x.conversation_id IN (SELECT conversation_id FROM chat_periods WHERE tenant_id = ? AND person_id = ?) AND NOT ${HELD}`,
      )
      .all(tenantId, tenantId, person.id);
    for (const line of about) {
      const text = openWords(line.body, '');
      if (!called.some((name) => names(text, name))) continue;
      gone.run(line.id);
      touched.add(line.conversation_id);
    }
    // What they put on what others wrote.
    const marked = db
      .prepare(`SELECT r.id, x.conversation_id FROM chat_reactions r JOIN chat_messages x ON x.id = r.message_id WHERE x.tenant_id = ? AND r.user_id = ? AND NOT ${HELD}`)
      .all(tenantId, person.id);
    const unmark = db.prepare('DELETE FROM chat_reactions WHERE id = ?');
    for (const r of marked) {
      unmark.run(r.id);
      touched.add(r.conversation_id);
    }
    const kept = theirs.filter((m) => m.held && m.kind === 'text').length;
    // And the few words they show colleagues beside their name now (services/presence.js).
    db.prepare('DELETE FROM presence_status WHERE tenant_id = ? AND user_id = ?').run(tenantId, person.id);
    // Of somebody who is gone, that they were ever in one: unless a hold may ask.
    if (person.gone && !kept) {
      db.prepare(`DELETE FROM chat_periods WHERE tenant_id = ? AND person_id = ? AND ${NO_HOLD_ON_PERIOD}`).run(tenantId, person.id);
    } else if (!kept) {
      // Still here: when they were in what stays, and not under which name, which
      // would come back in the list once their login is deleted, and in a copy.
      db.prepare(`UPDATE chat_periods SET name = '' WHERE tenant_id = ? AND person_id = ? AND ${NO_HOLD_ON_PERIOD}`).run(tenantId, person.id);
    }
    // One word for each conversation, however much went: begin again.
    for (const id of touched) tellOf(tenantId, id, 'reset');
    return { messages, held: kept, files: files.length };
  });
  takeOffDisk(files);
  return { ...done, person };
}
