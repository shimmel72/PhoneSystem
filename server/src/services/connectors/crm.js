import { db } from '../../db/index.js';
import { withoutLabel } from '../spam.js';
import { nameSent } from './calls.js';
import { addPerson, lookable, peopleWith } from './contacts.js';
import { PROVIDERS, portalAddress, settingsOf } from './index.js';
import { clean, shownNumber, shownTime } from './notices.js';

/**
 * What a CRM is told: each whole call with somebody outside, once, beside the
 * person it was with, and a text as a note if that was asked for.
 *
 * What is copied out: both numbers, the caller's name as the telephone network
 * sent it (only where nobody there has the number), the lines that rang, who
 * answered, when, how long they talked, and whether a voicemail was left. If
 * ticked, a link to the recording in this portal, and the words of a text.
 * Never a recording, a voicemail, a transcript or a fax.
 *
 * Calls are found by the webhooks' own reader and calls.js. One to or from 911,
 * 933, 988 or 711, or from somebody who may be a dispatcher ringing back, is
 * left out there and so never gets here.
 */

export const CRM_NOTICES = [
  { key: 'answered', label: 'Calls you answered', hint: 'Who rang, which line answered, when and how long you talked.' },
  { key: 'outbound', label: 'Calls you made', hint: 'Whom you rang, from which line, and whether they answered.' },
  { key: 'missed', label: 'Missed calls', hint: 'Somebody outside rang, nobody answered and no message was left.' },
  { key: 'voicemail', label: 'Voicemail', hint: 'That a message was left. Not the message, and not its words.' },
  { key: 'text', label: 'Texts', hint: 'That a text came or went, on your texting numbers. The words only if you tick them below.' },
];
/** What becomes of a call with a number that nobody in the CRM has. */
export const UNKNOWN = ['skip', 'log', 'create'];

export const CRM_EVENTS = { answered: 'call.ended', outbound: 'call.ended', missed: 'call.ended', voicemail: 'call.ended', text: 'text.received,text.sent' };

const utc = (value) => (/[TZ]/.test(String(value)) ? Date.parse(value) : Date.parse(`${String(value).replace(' ', 'T')}Z`));
const KIND_OF = { answered: 'answered', missed: 'missed', voicemail: 'voicemail' };

function text(t) {
  const inbound = t.direction === 'in';
  const [from, to] = [inbound ? t.peer_number || t.from_number : t.from_number, inbound ? t.to_number : t.peer_number || t.to_number];
  return {
    kind: 'text', id: t.id, inbound, from, to, pictures: t.media_count, person: inbound ? null : t.user_id,
    at: new Date(utc(t.sent_at || t.created_at)).toISOString(), stored: t.created_at, ours: inbound ? to : from, rang: [],
  };
}

/** An event as it waits in the queue. `ours` and `lines` say whose it is, for the numbers and lines somebody chose. */
export const CRM_FOUND = {
  'call.ended': (call, tenantId) => {
    const inbound = call.direction === 'inbound';
    const rows = db.prepare('SELECT line_extension FROM cdrs WHERE tenant_id = ? AND (linkedid = ? OR uniqueid = ?) ORDER BY id').all(tenantId, call.call_id, call.call_id);
    const rang = inbound ? [...new Set(rows.map((r) => r.line_extension).filter(Boolean))] : [call.line].filter(Boolean);
    return {
      kind: inbound ? KIND_OF[call.result] : 'outbound',
      id: call.call_id, inbound, from: call.from, to: call.to, answered: call.result === 'answered', line: inbound ? call.answered_by : call.line,
      name: inbound ? withoutLabel(tenantId, nameSent(tenantId, call)) : '',
      rang, seconds: call.talk_seconds, recording: call.recording_id, at: call.started_at, ours: inbound ? call.to : call.from,
    };
  },
  'text.received': text,
  'text.sent': text,
};

const lastTen = (n) => String(n ?? '').replace(/\D/g, '').slice(-10);

/** Which owner there a line, or a person of the account, is. '' where nobody is known to be. */
async function ownerOf(c, notice, o) {
  // Rung by one line only, it was for them. A group's missed call is nobody's own.
  const line = notice.line || (notice.rang.length === 1 ? notice.rang[0] : '');
  const user = db
    .prepare(`SELECT u.id, u.email FROM users u WHERE u.tenant_id = @tenant AND u.id = COALESCE(@person, (SELECT user_id FROM extensions WHERE tenant_id = @tenant AND number = @line))`)
    .get({ tenant: c.tenant_id, person: notice.person ?? null, line });
  if (!user) return '';
  return ownerFor(await PROVIDERS[c.provider].owners(c, o), user, chosenOwners(c.id));
}
/** What an administrator chose, or whoever has the same email address. */
export function ownerFor(owners, user, chosen) {
  const said = chosen.get(user.id);
  if (said === 'none') return '';
  return (owners.find((p) => p.id === said) ?? owners.find((p) => p.email && p.email.toLowerCase() === user.email.toLowerCase()))?.id ?? '';
}
export const chosenOwners = (id) => new Map(db.prepare('SELECT user_id, owner_id FROM connection_people WHERE connection_id = ?').all(id).map((p) => [p.user_id, p.owner_id]));

const talkedFor = (seconds) => [seconds >= 60 && `${Math.floor(seconds / 60)} min`, (seconds % 60 || seconds < 60) && `${seconds % 60} s`].filter(Boolean).join(' ');

/**
 * What is said of it: a title, and lines in plain words that each provider
 * writes in its service's own way. `when` and `talked` are for a service that
 * has no field for them.
 */
function written(c, notice, { crm }) {
  const other = notice.inbound ? notice.from : notice.to;
  const number = /\d{3}/.test(other) ? shownNumber(other) : 'a hidden number';
  const did = db.prepare('SELECT label FROM dids WHERE tenant_id = ? AND substr(e164, -10) = ?').get(c.tenant_id, lastTen(notice.ours));
  const named = (n) => clean(`${n} ${db.prepare('SELECT display_name FROM extensions WHERE tenant_id = ? AND number = ?').get(c.tenant_id, n)?.display_name ?? ''}`);
  const ours = lastTen(notice.ours).length === 10 ? `${shownNumber(notice.ours)}${did?.label ? `, ${clean(did.label)}` : ''}` : '';
  const ref = `PS-${c.tenant_id}-${notice.kind === 'text' ? `T${notice.id}` : notice.id}`;
  const parts = [];
  let title;
  if (notice.kind === 'text') {
    title = `Text ${notice.inbound ? 'from' : 'to'} ${number}`;
    parts.push(`${title}${ours ? `, ${notice.inbound ? 'to' : 'from'} ${ours}` : ''}${notice.pictures ? ', with a picture' : ''}.`);
    // Read now and not kept with what waits: erased meanwhile, it is not told.
    const words = crm.words && db.prepare("SELECT body FROM sms_messages WHERE id = ? AND tenant_id = ? AND purpose = 'texting'").get(notice.id, c.tenant_id)?.body;
    if (words) parts.push(words);
  } else {
    title = { answered: `Call from ${number}`, missed: `Missed call from ${number}`, voicemail: `Voicemail from ${number}`, outbound: `Call to ${number}${notice.answered ? '' : ', no answer'}` }[notice.kind];
    if (ours) parts.push(`${notice.inbound ? 'To' : 'From'} ${ours}.`);
    if (notice.line) parts.push(`${notice.inbound ? 'Answered' : 'Made'} by ${named(notice.line)}.`);
    else if (notice.rang.length) parts.push(`Rang ${notice.rang.slice(0, 5).map(named).join(', ')}${notice.rang.length > 5 ? ` and ${notice.rang.length - 5} more` : ''}.`);
    if (notice.kind === 'voicemail') parts.push('They left a voicemail.');
    // Of a missed call it would be of the ringing.
    if (crm.recording_link && notice.answered && notice.recording && portalAddress()) parts.push(`Recording, for whoever may hear it in the portal: ${portalAddress()}/recordings?id=${notice.recording}`);
  }
  const { timezone } = db.prepare('SELECT timezone FROM tenants WHERE id = ?').get(c.tenant_id) ?? {};
  return {
    title, ref, number, lines: [...parts, `Ref ${ref}`], when: shownTime(notice.at, timezone), day: dayOf(notice.at, timezone), talked: notice.answered && notice.kind !== 'text' ? talkedFor(notice.seconds) : '',
  };
}

/** The date it happened on where the account is, as yyyy-mm-dd, for a service that files things by the day. */
function dayOf(at, zone) {
  try {
    return new Date(at).toLocaleDateString('en-CA', { timeZone: zone || 'UTC' });
  } catch {
    return new Date(at).toISOString().slice(0, 10);
  }
}

/** A number as others know it. An extension is of no use to anybody there. */
const outside = (n) => (String(n ?? '').replace(/\D/g, '').length >= 7 ? String(n) : '');

/** Ends before the queue would take whatever was being sent for lost. */
const WITHIN_MS = 90_000;
/**
 * Puts one of them in the CRM. Answers { skipped } where it is not wanted
 * there, and throws what else came of it (http.js, Trouble).
 */
export async function tellCrm(c, job, notice) {
  const provider = PROVIDERS[c.provider];
  const o = { by: Date.now() + WITHIN_MS };
  if (notice.kind === 'test') {
    await provider.test(c, o);
    return {};
  }
  const settings = settingsOf(c);
  const what = notice.kind === 'text' ? 'notes' : 'calls';
  const entry = written(c, notice, settings);
  const at = Date.parse(notice.at);
  const other = lookable(c.tenant_id, notice.inbound ? notice.from : notice.to);
  // One went out before and nobody knows whether it arrived.
  const who = () => (other ? peopleWith(c, other, o) : []);
  if (job.unsure && (await provider.has(c, what, { at, ref: entry.ref, who }, o))) return {};

  // Many carriers send the number again where the name would be.
  const sent = clean(notice.name ?? '');
  const name = other && lastTen(sent) === lastTen(other) ? '' : sent;
  let made = null;
  // As we remember them; then asked anew; and at last on nobody's name there.
  for (const go of ['known', 'fresh', 'unowned']) {
    const fresh = go !== 'known';
    let people = made ? [made] : other ? await peopleWith(c, other, { ...o, fresh: go === 'fresh' }) : [];
    if (!people.length) {
      if (settings.crm.unknown === 'skip') return { skipped: 'no_contact' };
      if (settings.crm.unknown === 'create' && other) {
        made = await addPerson(c, other, name || entry.number, o);
        people = [made];
      }
      if (name && !entry.named) {
        entry.named = true;
        entry.lines.unshift(`Caller’s name as it was sent: ${name}.`);
      }
      // There are services where a note belongs to somebody or cannot be.
      if (provider.besideSomebody?.includes(what) && !people.length) return { skipped: 'no_contact' };
    }
    const owner = go === 'unowned' ? '' : await ownerOf(c, notice, { ...o, fresh });
    // Beside the first of them, where only one can be.
    const others = provider.onePerson && people.length > 1 ? [`Also with this number in ${provider.name}: ${people.slice(1).map((p) => clean(p.name) || 'somebody without a name').join(', ')}.`] : [];
    // Written down first: the portal may stop before the answer is here.
    db.prepare('UPDATE connector_jobs SET unsure = 1 WHERE id = ?').run(job.id);
    try {
      await provider.add(c, what, { ...notice, ...entry, lines: [...others, ...entry.lines], from: outside(notice.from), to: outside(notice.to), people: people.map((p) => p.id), owner }, o);
      return {};
    } catch (err) {
      if (err.meaning !== 'refused' && err.meaning !== 'wait') throw err;
      // It said no: so it is not there.
      db.prepare('UPDATE connector_jobs SET unsure = 0 WHERE id = ?').run(job.id);
      // A contact or an owner we remember may have been taken out there since.
      if (err.meaning === 'wait' || err.reason === 'no_permission' || (fresh && !owner)) throw err;
    }
  }
  return {};
}
