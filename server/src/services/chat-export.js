import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { db } from '../db/index.js';
import { openWords } from '../lib/chat-words.js';
import { csvRow } from '../lib/csv.js';
import { roomFor } from '../lib/disk-room.js';
import { HttpError } from '../lib/http.js';
import { readMedia, sealBuffer } from '../lib/media-vault.js';
import { zipFiles } from '../lib/zip.js';
import { chatRoot, resolveChatFile } from './chat-files.js';
import { peopleOfRecord } from './chat-records.js';

/**
 * A copy of what was written in chat, for a court, an auditor, or a person who
 * asks for what is kept about them.
 *
 * It is the one way an administrator gets to read conversations they are not
 * in, so it is not a page to look things up on: it asks for the password and a
 * reason, takes in what was asked for and no more, can be fetched by whoever
 * asked and by nobody else, every administrator sees that it was made, and it
 * is gone after a week. Everybody in a conversation can read that it exists
 * (the notice under Details).
 *
 * Made in the background, in several zip files, so that however much there is
 * the portal goes on answering and never has more than one of them in memory.
 */

const PART = 24 * 1024 * 1024;
/** The rows of one file, before another is begun. A spreadsheet has to open it. */
const TABLE = 5 * 1024 * 1024;
const PIECE = 200;
/** Kept so long for whoever asked. */
export const EXPORT_DAYS = 7;
/** One that has said nothing for so long was cut off, by a restart for instance. */
const QUIET_MINUTES = 10;

const deflate = promisify(zlib.deflateRaw);
const breathe = () => new Promise((resume) => setImmediate(resume));
const sha = (data) => crypto.createHash('sha256').update(data).digest('hex');

const folderOf = (e) => resolveChatFile(path.join(String(e.tenant_id), `export-${e.id}`));

export const exportShown = (e, user) => {
  const parts = JSON.parse(e.parts);
  const ids = JSON.parse(e.ref_ids);
  return {
    id: e.id,
    status: e.status,
    why: e.why,
    reason: e.reason,
    scope: e.scope,
    ref_ids: ids,
    from: e.from_date,
    to: e.to_date,
    asked_by: e.asked_by,
    mine: e.user_id === user.id,
    messages: e.messages,
    files: e.files,
    parts: e.status === 'ready' ? parts.map(({ bytes, sha256 }) => ({ bytes, sha256 })) : [],
    created_at: e.created_at,
    until: e.ready_at ? new Date(Date.parse(`${e.ready_at.replace(' ', 'T')}Z`) + EXPORT_DAYS * 86_400_000).toISOString() : null,
  };
};

/** Every one there was, for every administrator of the account: that a copy was made is not a secret among them. */
export const exportsOf = (tenantId, user) =>
  db.prepare('SELECT * FROM chat_exports WHERE tenant_id = ? ORDER BY id DESC LIMIT 50').all(tenantId).map((e) => exportShown(e, user));

/** The part of it that says which messages, and the values for it. */
function wanted(e) {
  const ids = JSON.parse(e.ref_ids);
  const marks = ids.map(() => '?').join(',');
  const where = ['x.tenant_id = ?'];
  const values = [e.tenant_id];
  if (e.scope === 'conversation') {
    where.push(`x.conversation_id IN (${marks})`);
    values.push(...ids);
  } else if (e.scope === 'people') {
    // What they wrote, and what was written where they could read it.
    where.push(`(x.author_id IN (${marks}) OR EXISTS (SELECT 1 FROM chat_periods p WHERE p.conversation_id = x.conversation_id AND p.person_id IN (${marks})
                  AND x.id > p.from_message_id AND (p.until_id IS NULL OR x.id <= p.until_id)))`);
    values.push(...ids, ...ids);
  }
  if (e.from_date) {
    where.push('x.created_at >= ?');
    values.push(e.from_date);
  }
  if (e.to_date) {
    where.push("x.created_at < datetime(?, '+1 day')");
    values.push(e.to_date);
  }
  return { where: where.join(' AND '), values };
}

/** How much one would hold, before it is begun. */
export function sizeOf(e) {
  const { where, values } = wanted(e);
  const { messages, bytes } = db.prepare(`SELECT count(*) AS messages, coalesce(sum(length(x.body)), 0) AS bytes FROM chat_messages x WHERE ${where} AND x.kind = 'text'`).get(...values);
  const files = db.prepare(`SELECT count(*) AS n, coalesce(sum(f.bytes), 0) AS bytes FROM chat_messages x JOIN chat_files f ON f.message_id = x.id AND f.status IN ('stored', 'held') WHERE ${where}`).get(...values);
  return { messages, files: files.n, bytes: bytes + files.bytes };
}

export function beginExport(user, { reason, scope, ref_ids: ids, from = '', to = '' }) {
  if (db.prepare(`SELECT 1 FROM chat_exports WHERE tenant_id = ? AND status = 'building' AND beat_at > datetime('now', '-${QUIET_MINUTES} minutes')`).get(user.tenant_id)) {
    throw new HttpError(409, 'A copy is being made on this account already. Wait until it is ready.');
  }
  const row = { tenant_id: user.tenant_id, scope, ref_ids: JSON.stringify(ids), from_date: from, to_date: to };
  const size = sizeOf(row);
  if (!size.messages && !size.files) throw new HttpError(422, 'There is nothing in chat that matches this.');
  if (!roomFor(size.bytes * 2, chatRoot())) throw new HttpError(409, 'The server has no room for this copy at the moment. Choose fewer people or a shorter time, or ask your phone company to make room.');
  const made = db
    .prepare('INSERT INTO chat_exports (tenant_id, user_id, asked_by, reason, scope, ref_ids, from_date, to_date) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *')
    .get(user.tenant_id, user.id, user.email, reason, scope, row.ref_ids, from, to);
  return { export: made, size };
}

/** Does it. Never throws: what went wrong is on the row. */
export async function buildExport(id) {
  const e = db.prepare("SELECT * FROM chat_exports WHERE id = ? AND status = 'building'").get(id);
  if (!e) return;
  try {
    const done = await build(e);
    const { changes } = db
      .prepare("UPDATE chat_exports SET status = 'ready', parts = ?, messages = ?, files = ?, ready_at = datetime('now') WHERE id = ? AND status = 'building'")
      .run(JSON.stringify(done.parts), done.messages, done.files, e.id);
    // Given up on, or its account deleted, while it was being made.
    if (!changes) removeFolder(e);
  } catch (err) {
    console.error(`[chat] copy ${e.id} could not be made: ${err.message}`);
    removeFolder(e);
    db.prepare("UPDATE chat_exports SET status = 'failed', why = ? WHERE id = ?").run(
      err instanceof HttpError ? err.message : 'It could not be made. Try again, and ask your phone company if it keeps happening.', e.id,
    );
  }
}

const NAMES = /[^\p{L}\p{N} ._-]+/gu;
const plainName = (text, otherwise) => (text.normalize('NFC').replace(NAMES, '_').replace(/^[ .]+|[ .]+$/g, '').slice(0, 60) || otherwise);

async function build(e) {
  const parts = [];
  const sums = [];
  let entries = [];
  let held = 0;
  const alive = () => {
    if (!db.prepare("UPDATE chat_exports SET beat_at = datetime('now') WHERE id = ? AND status = 'building'").run(e.id).changes) throw new Error('it was given up on');
  };
  const flush = async () => {
    if (!entries.length) return;
    alive();
    await breathe();
    const zip = zipFiles(entries);
    entries = [];
    held = 0;
    if (!roomFor(zip.length, chatRoot())) throw new HttpError(409, 'The server ran out of room for files while it was made.');
    const file = path.join(folderOf(e), String(parts.length + 1));
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    sealBuffer(file, zip);
    parts.push({ bytes: zip.length, sha256: sha(zip) });
    await breathe();
  };
  const add = async (name, data) => {
    if (held && held + data.length > PART) await flush();
    sums.push(`${sha(data)}  ${name}`);
    entries.push({ name, data, packed: await deflate(data) });
    held += data.length;
    alive();
  };

  const { where, values } = wanted(e);
  const people = new Map(peopleOfRecord(e.tenant_id).map((p) => [p.id, p]));
  const who = (id) => (id ? people.get(id)?.name ?? '' : '');
  const conversations = db
    .prepare(`SELECT * FROM chat_conversations c WHERE c.tenant_id = ? AND EXISTS (SELECT 1 FROM chat_messages x WHERE x.conversation_id = c.id AND ${where}) ORDER BY c.id`)
    .all(e.tenant_id, ...values);

  let messages = 0;
  let files = 0;
  const lost = [];
  const list = [csvRow(['conversation', 'kind', 'name', 'topic', 'private', 'created_utc', 'archived_utc', 'folder'])];
  const members = [csvRow(['conversation', 'person', 'name', 'email', 'from_utc', 'until_utc', 'could_read_after_message', 'could_read_up_to_message'])];
  const earlier = [csvRow(['conversation', 'message', 'what_was_done', 'when_utc', 'done_by', 'text_before'])];

  for (const c of conversations) {
    const folder = `conversations/${c.id}-${plainName(c.name || c.kind, c.kind)}`;
    list.push(csvRow([c.id, c.kind === 'dm' ? 'between two' : c.kind, c.name, c.topic, c.is_private ? 'yes' : 'no', c.created_at, c.archived_at ?? '', folder]));
    for (const p of db.prepare('SELECT * FROM chat_periods WHERE conversation_id = ? ORDER BY id').all(c.id)) {
      members.push(csvRow([c.id, p.person_id, who(p.person_id) || p.name, people.get(p.person_id)?.email ?? '', p.joined_at, p.left_at ?? '', p.from_message_id, p.until_id ?? '']));
    }
    const heading = csvRow(['message', 'sent_utc', 'person', 'name', 'kind', 'text', 'changed_utc', 'deleted_utc', 'deleted_by', 'answers_message', 'calls', 'reactions', 'files']);
    let table = [heading];
    let size = 0;
    let count = 0;
    const save = async () => {
      count += 1;
      await add(`${folder}/messages${count > 1 ? `-${count}` : ''}.csv`, Buffer.from(`\ufeff${table.join('\r\n')}\r\n`));
      table = [heading];
      size = 0;
    };
    let after = 0;
    for (;;) {
      const rows = db.prepare(`SELECT x.* FROM chat_messages x WHERE x.conversation_id = ? AND x.id > ? AND ${where} ORDER BY x.id LIMIT ${PIECE}`).all(c.id, after, ...values);
      if (!rows.length) break;
      after = rows[rows.length - 1].id;
      const marks = rows.map(() => '?').join(',');
      const ids = rows.map((r) => r.id);
      const on = db.prepare(`SELECT * FROM chat_files WHERE message_id IN (${marks}) AND status IN ('stored', 'held') ORDER BY id`).all(...ids);
      const calls = db.prepare(`SELECT * FROM chat_mentions WHERE message_id IN (${marks})`).all(...ids);
      const signs = db.prepare(`SELECT * FROM chat_reactions WHERE message_id IN (${marks}) ORDER BY id`).all(...ids);
      for (const v of db.prepare(`SELECT * FROM chat_versions WHERE message_id IN (${marks}) ORDER BY id`).all(...ids)) {
        earlier.push(csvRow([c.id, v.message_id, v.what, v.created_at, who(v.done_by), openWords(v.body)]));
      }
      for (const m of rows) {
        const named = [];
        for (const f of on.filter((x) => x.message_id === m.id)) {
          const name = `${folder}/files/${f.id}-${plainName(openWords(f.name, 'file'), 'file')}`;
          let data = null;
          try {
            data = readMedia(resolveChatFile(f.path));
          } catch (err) {
            // One that is damaged or gone does not take the rest with it, and the copy says so.
            console.error(`[chat] file ${f.id} is missing from copy ${e.id}: ${err.code ?? err.message}`);
            lost.push(name);
          }
          if (data) {
            await add(name, data);
            files += 1;
          }
          named.push(`${name}${f.status === 'held' ? ' (deleted with its message)' : ''}${data ? '' : ' (not on the server any more)'}`);
        }
        const line = csvRow([
          m.id, m.created_at, m.author_id ?? '', who(m.author_id) || m.author_name || 'Somebody', m.kind === 'text' ? 'message' : 'written by the page', openWords(m.body),
          m.edited_at ?? '', m.deleted_at ?? '', who(m.deleted_by), m.reply_to ?? '',
          calls.filter((x) => x.message_id === m.id).map((x) => (x.user_id ? who(x.user_id) : 'everyone')).join('; '),
          signs.filter((x) => x.message_id === m.id).map((x) => `${x.reaction}: ${who(x.user_id)}`).join('; '), named.join('; '),
        ]);
        table.push(line);
        size += line.length;
        if (m.kind === 'text') messages += 1;
        if (size > TABLE) await save();
      }
      alive();
      await breathe();
    }
    if (table.length > 1) await save();
  }

  const csv = (rows) => Buffer.from(`\ufeff${rows.join('\r\n')}\r\n`);
  await add('conversations.csv', csv(list));
  await add('people.csv', csv(members));
  if (earlier.length > 1) await add('earlier-versions.csv', csv(earlier));
  const account = db.prepare('SELECT name FROM tenants WHERE id = ?').get(e.tenant_id);
  await add('README.txt', Buffer.from(readme(e, account, people, { messages, files, conversations: conversations.length, versions: earlier.length - 1, lost })));
  entries.push({ name: 'SHA256SUMS.txt', data: `${sums.join('\n')}\n` });
  await flush();
  return { parts, messages, files };
}

function readme(e, account, people, n) {
  const ids = JSON.parse(e.ref_ids);
  const what = e.scope === 'account' ? 'every conversation on the account'
    : e.scope === 'people' ? `what these people wrote or could read: ${ids.map((id) => people.get(id)?.name ?? `person ${id}`).join(', ')}`
      : `conversation ${ids.join(', ')}`;
  return [
    `Team chat of ${account?.name ?? 'an account'}`,
    '',
    `Asked for by   ${e.asked_by}, ${e.created_at} UTC`,
    `Reason         ${e.reason}`,
    `What           ${what}`,
    `Sent           ${e.from_date || 'from the beginning'} to ${e.to_date || 'the day it was made'}, whole days, UTC`,
    `In it          ${n.messages} messages and ${n.files} files, in ${n.conversations} conversations`,
    '',
    'It may be in several zip files. Unpack them all into the same folder.',
    '',
    'conversations.csv      one line for each conversation, and the folder it is in',
    'people.csv             who was in each, from when and until when, and which messages they could read',
    'conversations/...      the messages of each, and the files sent in it',
    ...(n.versions ? ['earlier-versions.csv   what messages said before they were changed or deleted, where a legal hold kept it'] : []),
    'SHA256SUMS.txt         a checksum of every file here: sha256sum -c SHA256SUMS.txt',
    '',
    'All times are UTC. A message that was deleted has its line, without its words, unless a legal hold',
    'covered it at the time: then they are in earlier-versions.csv. The files were not checked for viruses.',
    'A cell that begins with a character a spreadsheet would run as a formula has a tab and an apostrophe',
    'put in front of it.',
    ...(n.lost.length ? ['', 'These files could not be read on the server and are not here:', ...n.lost.map((x) => `  ${x}`)] : []),
    '',
  ].join('\r\n');
}

/** One of the zip files, for whoever asked for it. */
export function exportPart(user, id, n) {
  const e = db.prepare("SELECT * FROM chat_exports WHERE id = ? AND tenant_id = ? AND user_id = ? AND status = 'ready'").get(Number(id), user.tenant_id, user.id);
  const part = e && JSON.parse(e.parts)[n - 1];
  if (!part) throw new HttpError(404, 'There is no such copy, or it was made for somebody else, or its time is up.');
  try {
    return { e, count: JSON.parse(e.parts).length, data: readMedia(path.join(folderOf(e), String(n))) };
  } catch (err) {
    console.error(`[chat] copy ${e.id} could not be read: ${err.code ?? err.message}`);
    throw new HttpError(410, 'This copy is not on the server any more. Make it again.');
  }
}

function removeFolder(e) {
  try {
    fs.rmSync(folderOf(e), { recursive: true, force: true });
    return true;
  } catch (err) {
    console.error(`[chat] could not delete copy ${e.id}: ${err.code ?? err.message}`);
    return false;
  }
}

/** Done with, before its week is over. Any administrator may: it is a copy, and the row says that it was there. */
export function dropExport(tenantId, id) {
  const e = db.prepare("SELECT * FROM chat_exports WHERE id = ? AND tenant_id = ? AND status IN ('building', 'ready')").get(Number(id), tenantId);
  if (!e) throw new HttpError(404, 'There is no such copy.');
  db.prepare("UPDATE chat_exports SET status = 'gone', parts = '[]' WHERE id = ?").run(e.id);
  removeFolder(e);
  return e;
}

/** Copies whose week is over, and ones that were cut off. */
export function sweepExports() {
  db.prepare(
    `UPDATE chat_exports SET status = 'failed', why = 'The server was restarted while it was being made. Make it again.'
      WHERE status = 'building' AND beat_at < datetime('now', '-${QUIET_MINUTES} minutes')`,
  ).run();
  db.prepare(`UPDATE chat_exports SET status = 'gone' WHERE status = 'ready' AND ready_at < datetime('now', '-${EXPORT_DAYS} days')`).run();
  // The folder too, and again if that did not work the last time.
  for (const e of db.prepare("SELECT * FROM chat_exports WHERE status IN ('gone', 'failed')").all()) {
    if (fs.existsSync(folderOf(e))) removeFolder(e);
  }
}
