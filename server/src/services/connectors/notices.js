import { db } from '../../db/index.js';
import { neverTold } from './calls.js';
import { CRM_EVENTS, CRM_FOUND } from './crm.js';
import { PROVIDERS, offered, portalAddress, settingsOf, whyNothingLeaves } from './index.js';
import { addJob } from './jobs.js';

/**
 * What a connected service is told: who, on which number or line, when, and
 * where to look. Never the words of a text, a transcript, a recording or a fax.
 * A CRM is told more, and that is in crm.js.
 *
 * Events are found by the webhooks' own reader (services/webhooks.js), which
 * asks noticeTakers() who else wants to know. What it leaves out there never
 * gets here: calls, texts and voicemail to and from 911, 933, 988 and 711
 * before anything else. A fax, which it does report to an account's own
 * webhook, is held to the same rule below.
 */

const EVENT_OF = { missed: 'call.ended', voicemail: 'voicemail.received', text: 'text.received', fax: 'fax.received' };

const utc = (value) => (/[TZ]/.test(String(value)) ? Date.parse(value) : Date.parse(`${String(value).replace(' ', 'T')}Z`));

/** The connections to tell, each as the reader knows a webhook, with `take` for what to do with an event. */
export function noticeTakers() {
  const left = new Map();
  const why = (id) => left.get(id) ?? left.set(id, whyNothingLeaves(id)).get(id);
  return db
    // One that has to be approved again: what happens meanwhile waits for that.
    .prepare("SELECT * FROM connections WHERE status IN ('ok', 'reconnect')")
    .all()
    .filter((c) => offered(c.provider) && !why(c.tenant_id))
    .map((c) => ({ c, settings: settingsOf(c) }))
    .filter(({ settings }) => settings.events.length)
    .map(({ c, settings }) => ({
      tenant_id: c.tenant_id,
      created_at: c.told_since,
      events: settings.events.map((k) => (settings.crm ? CRM_EVENTS : EVENT_OF)[k]).join(','),
      take: (event, eventId, row) => {
        // One that cannot be made sense of is left out. The reader goes on for
        // everybody's webhooks, and would otherwise come back to it for ever.
        try {
          const found = (PROVIDERS[c.provider].crm ? CRM_FOUND : FOUND)[event](row, c.tenant_id);
          if (!found || (found.stored && utc(found.stored) < utc(c.told_since))) return;
          if (!settings.events.includes(found.kind) || !concerns(c.tenant_id, settings.lines, found)) return;
          const { stored: _stored, lines: _lines, ...notice } = found;
          addJob(c, notice, eventId);
        } catch (err) {
          console.error(`[connectors] ${eventId} could not be told to connection ${c.id}: ${err.message}`);
        }
      },
    }));
}

/** An event as a notice: { kind, from, name, to, rang, at, … }, or null where there is nothing to say. */
const FOUND = {
  'call.ended': (call, tenantId) => {
    if (call.direction !== 'inbound' || call.result !== 'missed') return null;
    const rows = db.prepare('SELECT clid, line_extension FROM cdrs WHERE tenant_id = ? AND (linkedid = ? OR uniqueid = ?) ORDER BY id').all(tenantId, call.call_id, call.call_id);
    return {
      kind: 'missed',
      from: call.from,
      name: rows.map((r) => /^"([^"]*)"/.exec(String(r.clid ?? '').trim())?.[1]).find(Boolean) ?? '',
      to: call.to,
      rang: [...new Set(rows.map((r) => r.line_extension).filter(Boolean))],
      at: call.started_at,
    };
  },
  'voicemail.received': (m, tenantId) => {
    // One a colleague passed on was told of when it was left.
    if (m.forwarded_by) return null;
    const box = db
      .prepare('SELECT b.name, b.mailbox, e.number FROM voicemail_boxes b LEFT JOIN extensions e ON e.id = b.extension_id WHERE b.id = ? AND b.tenant_id = ?')
      .get(m.box_id, tenantId);
    const began = utc(m.received_at);
    return {
      kind: 'voicemail',
      from: m.caller_id_num,
      name: m.caller_id_name,
      to: m.called_number,
      rang: [],
      box: [box?.mailbox, box?.name].filter(Boolean).join(' '),
      // A channel for one line hears of what was left after that line rang, in whichever mailbox.
      lines: [box?.number, ...(m.rang ?? [])],
      seconds: m.duration,
      at: new Date(began).toISOString(),
      stored: m.created_at,
    };
  },
  'text.received': (t) => ({
    kind: 'text', from: t.peer_number || t.from_number, name: '', to: t.to_number, rang: [], pictures: t.media_count, at: new Date(utc(t.created_at)).toISOString(), stored: t.created_at,
  }),
  'fax.received': (f, tenantId) =>
    neverTold({ tenantId, from: f.from_number, to: f.to_number, inbound: true, began: utc(f.created_at) })
      ? null
      : { kind: 'fax', from: f.from_number, name: '', to: f.to_number, rang: [], pages: f.pages, at: new Date(utc(f.created_at)).toISOString(), stored: f.created_at },
};

const lastTen = (n) => String(n ?? '').replace(/\D/g, '').slice(-10);

/** Whether it came in on a number, or rang or was made by a line, that somebody ticked. */
function concerns(tenantId, lines, { to, ours = to, rang, lines: more = [] }) {
  if (!lines) return true;
  const chosen = (table, column, ids) =>
    ids.length ? db.prepare(`SELECT ${column} AS n FROM ${table} WHERE tenant_id = ? AND id IN (${ids.map(() => '?').join(',')})`).all(tenantId, ...ids).map((r) => r.n) : [];
  const numbers = chosen('dids', 'e164', lines.dids).map(lastTen);
  if (lastTen(ours) && numbers.includes(lastTen(ours))) return true;
  const extensions = chosen('extensions', 'number', lines.extensions);
  return [...rang, ...more].some((n) => extensions.includes(n));
}

// ------------------------------------------------------------------ words ---

/** A name as a caller sent it: one line, and no longer than a name. */
export const clean = (text, most = 80) => String(text ?? '').replace(/[\p{C}\p{Z}\s]+/gu, ' ').trim().slice(0, most);

/** (212) 555-0143, or whatever it is where it is not a number like that. */
export function shownNumber(number) {
  const digits = String(number ?? '').replace(/\D/g, '');
  if (/^1?[2-9]\d{9}$/.test(digits)) {
    const d = digits.slice(-10);
    return `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`;
  }
  return clean(number, 40);
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function whoCalled({ from, name }) {
  const number = /\d{3}/.test(from) ? shownNumber(from) : '';
  const called = clean(name);
  if (!number) return called && !/anonymous|unknown|restricted/i.test(called) ? called : 'a hidden number';
  // Many carriers send the number again where the name would be.
  return called && lastTen(called) !== lastTen(from) ? `${called}, ${number}` : number;
}

const HEAD = {
  missed: (n) => `Missed call from ${whoCalled(n)}`,
  voicemail: (n) => `New voicemail from ${whoCalled(n)}, ${n.seconds < 60 ? plural(n.seconds, 'second') : `${Math.floor(n.seconds / 60)}:${String(n.seconds % 60).padStart(2, '0')} minutes`}`,
  text: (n) => `New text from ${whoCalled(n)}${n.pictures ? `, with ${n.pictures === 1 ? 'a picture' : `${n.pictures} pictures`}` : ''}`,
  fax: (n) => `New fax from ${whoCalled(n)}, ${plural(n.pages, 'page')}`,
};
const PAGE = { missed: '/calls', voicemail: '/voicemail', text: '/texting', fax: '/resources', test: '/settings?tab=integrations' };

export function shownTime(at, zone) {
  const opts = { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' };
  try {
    return new Date(at).toLocaleString('en-US', { ...opts, timeZone: zone || 'UTC' });
  } catch {
    return new Date(at).toLocaleString('en-US', { ...opts, timeZone: 'UTC' });
  }
}

/** The notice in words: { lines, link }. Names are looked up now, so that they are today's. */
export function wordsOf(tenantId, notice) {
  const link = portalAddress() ? `${portalAddress()}${PAGE[notice.kind]}` : '';
  if (notice.kind === 'test') {
    return { lines: ['This is a test from your phone system. Notices will arrive in this channel.'], link };
  }
  const { timezone } = db.prepare('SELECT timezone FROM tenants WHERE id = ?').get(tenantId);
  const did = db.prepare('SELECT label FROM dids WHERE tenant_id = ? AND substr(e164, -10) = ?').get(tenantId, lastTen(notice.to));
  const line = db.prepare('SELECT display_name FROM extensions WHERE tenant_id = ? AND number = ?');
  const rang = notice.rang.map((n) => clean(`${n} ${line.get(tenantId, n)?.display_name ?? ''}`));
  const where = [
    notice.to && `To ${shownNumber(notice.to)}${did?.label ? `, ${clean(did.label)}` : ''}`,
    notice.box && `Mailbox ${clean(notice.box)}`,
    rang.length && `Rang ${rang.slice(0, 5).join(', ')}${rang.length > 5 ? ` and ${rang.length - 5} more` : ''}`,
  ].filter(Boolean);
  return { lines: [HEAD[notice.kind](notice), where.join('. '), shownTime(notice.at, timezone)].filter(Boolean), link };
}
