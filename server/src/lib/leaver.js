import { db } from '../db/index.js';
import { randomPin } from './slug.js';
import { PIN_DIGITS, weakPin } from './pins.js';
import { decrypt } from './secrets.js';
import { audit } from './audit.js';
import { spendResetToken } from './setup-token.js';
import { forgetAllDevices } from './trusted-devices.js';
import { endAllSessions } from './sessions.js';
import { impliedExtensionFor, syncDeviceLines } from './device-lines.js';
import { EMERGENCY_KINDS, EMERGENCY_ONLY } from './emergency-only.js';
import { applyMailboxPin } from '../services/voicemail.js';
import { sweepHotDesks } from '../services/hotdesk.js';
import { configurationTouched } from '../services/auto-apply.js';
import { noticeOfPhonesOff } from '../services/account-notices.js';

/**
 * Switching a person off, or a line, and what happens to the phones.
 *
 * Switching a login off always took service from the devices filed to that
 * person, and a line that is switched off has always told callers it is not
 * in service. Two kinds of phone fell between those. One with nobody's name on
 * it -- the lobby's, plugged in on a leaver's line -- went on calling out, on
 * the account's bill. And so did any phone on a line that had been switched
 * off, whoever it belonged to: the line stopped taking calls and never stopped
 * making them.
 *
 * Taking those phones off the switch would have closed it, and would have put
 * phones on walls that look like phones and cannot reach 911. So a phone with
 * a handset somebody can pick up is kept for emergency calls
 * (lib/emergency-only.js), and everything else on the line is switched off.
 *
 * WHAT IS SWITCHED OFF COMES BACK BY ITSELF, and only that. `disabled_by`
 * says which of the two did it, and when the login or the line is switched on
 * again the phones it took are put back as they were. A phone somebody has
 * changed on the Devices page since carries their mark instead ('admin') and
 * is left as they left it.
 *
 * Nothing here runs by itself. It acts when a person switches a login or a
 * line off or on, so an update changes no phone: those already on a line that
 * was switched off before this existed are listed for the administrator on the
 * Emergency page (phonesOnDarkLines) and stay as they are.
 */

/** Why a phone went off, in devices.disabled_by. */
export const OFF_WITH_LOGIN = 'login_off';
export const OFF_WITH_LINE = 'line_off';
const OURS = [OFF_WITH_LOGIN, OFF_WITH_LINE];

/** Whether a device was switched off along with a login or a line, and not by somebody's own decision. */
export const wentOffWith = (device) => OURS.includes(device?.disabled_by);

/**
 * Why this phone has no service of its own, or null when nothing is wrong:
 * the login it is filed to is off, its line is, or the login of whoever holds
 * the line is. `because` is the mark; the rest is for a sentence.
 */
export function whyOff({ user_id: userId, extension_id: lineId }) {
  const person = (id) => (id ? db.prepare('SELECT name, status FROM users WHERE id = ?').get(Number(id)) : null);
  const holder = person(userId);
  if (holder && holder.status !== 'active') return { because: OFF_WITH_LOGIN, person: holder.name };
  const line = lineId ? db.prepare('SELECT number, status, user_id FROM extensions WHERE id = ?').get(Number(lineId)) : null;
  if (!line) return null;
  if (line.status !== 'active') return { because: OFF_WITH_LINE, line: line.number };
  const lineHolder = person(line.user_id);
  if (lineHolder && lineHolder.status !== 'active') return { because: OFF_WITH_LOGIN, person: lineHolder.name, line: line.number };
  return null;
}

/** The same, as the sentence somebody switching the phone on is answered with. */
export function whyOffSentence(why) {
  if (why.because === OFF_WITH_LINE) {
    return `Extension ${why.line}, the line this phone is on, is switched off. Switch the line on first, or move the phone to somebody whose line is in service.`;
  }
  return `${why.person}'s login is switched off, and this phone is ${why.line ? `on their line, extension ${why.line}` : 'theirs'}. ` +
    'Switch the login on first, or move the phone to somebody else.';
}

const onIt = (d) => ({ id: d.id, label: d.label, kind: d.kind, line: d.number ?? null });

/** The phones in service on these lines, and those filed to this person that can be kept for emergencies. */
function inService(tenantId, { lines = [], userId = null }) {
  return db
    .prepare(
      `SELECT d.*, e.number FROM devices d LEFT JOIN extensions e ON e.id = d.extension_id
        WHERE d.tenant_id = ? AND d.status = 'active' AND d.kind != 'test_phone'
          AND (d.extension_id IN (${lines.map(() => '?').join(',') || 'NULL'})
               OR (d.user_id = ? AND d.kind IN (${EMERGENCY_KINDS.map(() => '?').join(',')})))
        ORDER BY d.id`,
    )
    .all(Number(tenantId), ...lines.map(Number), userId ? Number(userId) : null, ...EMERGENCY_KINDS);
}

/**
 * Takes the phones on lines that have just gone dark out of ordinary service.
 *
 * A phone filed to somebody who still has another line in service follows them
 * to it, as it would if the line had been taken away (lib/device-lines.js).
 *
 * An app or a softphone filed to the person whose login went off is left as it
 * is. The switch has never known those while their login is off, and leaving
 * the row alone is what brings them back the moment it is on again.
 */
function takeOff(tenantId, where) {
  const kept = [];
  const off = [];
  for (const d of inService(tenantId, where)) {
    if (d.user_id && impliedExtensionFor(d.user_id, tenantId) && whyOff(d)?.because === OFF_WITH_LINE) {
      syncDeviceLines(tenantId, [d.user_id]);
      Object.assign(d, db.prepare('SELECT * FROM devices WHERE id = ?').get(d.id));
    }
    const why = whyOff(d);
    if (!why) continue;
    const stays = EMERGENCY_KINDS.includes(d.kind);
    if (!stays && d.user_id && why.because === OFF_WITH_LOGIN && whyOff({ user_id: d.user_id })) continue;
    db.prepare('UPDATE devices SET status = ?, disabled_by = ? WHERE id = ?').run(stays ? EMERGENCY_ONLY : 'disabled', why.because, d.id);
    (stays ? kept : off).push(onIt(d));
  }
  return { kept, off };
}

/**
 * Puts back every phone this file took out of service whose reason has gone:
 * the login or the line is on again, or the phone has been moved to somebody
 * who has service. Where one reason has gone and another holds, the mark
 * follows the one that holds.
 *
 * A phone whose line has been deleted is on no line at all. It is left as it
 * is: a phone nobody has given a line to is not one to start calling out again
 * by itself.
 */
export function bringBack(tenantId) {
  const back = [];
  const marked = db
    .prepare(
      `SELECT d.*, e.number FROM devices d LEFT JOIN extensions e ON e.id = d.extension_id
        WHERE d.tenant_id = ? AND d.disabled_by IN ('${OURS.join("', '")}') ORDER BY d.id`,
    )
    .all(Number(tenantId));
  for (const d of marked) {
    if (!d.extension_id) continue;
    const why = whyOff(d);
    if (!why) {
      db.prepare("UPDATE devices SET status = 'active', disabled_by = '' WHERE id = ?").run(d.id);
      back.push(onIt(d));
    } else if (why.because !== d.disabled_by) {
      db.prepare('UPDATE devices SET disabled_by = ? WHERE id = ?').run(why.because, d.id);
    }
  }
  return back;
}

const linesOf = (user) =>
  db.prepare('SELECT id, number FROM extensions WHERE user_id = ? AND tenant_id = ? ORDER BY number').all(user.id, user.tenant_id);

/** Records what became of the phones, tells the administrators, and has the switch told. */
function settled(req, { tenantId, entity, entityId, who, phones, detail = {} }) {
  const { kept = [], off = [], back = [] } = phones;
  configurationTouched();
  if (!kept.length && !off.length && !back.length) return phones;
  const names = (list) => list.map((d) => (d.line ? `${d.label} (extension ${d.line})` : d.label));
  audit(req, {
    action: back.length ? 'phones.back_in_service' : 'phones.out_of_service',
    entity,
    entityId,
    tenantId,
    detail: {
      ...detail,
      ...(kept.length ? { emergency_calls_only: names(kept) } : {}),
      ...(off.length ? { switched_off: names(off) } : {}),
      ...(back.length ? { in_service: names(back) } : {}),
    },
  });
  if (kept.length) noticeOfPhonesOff({ tenantId, who, phones: kept });
  return phones;
}

/**
 * What an answer says about it, or nothing at all when no phone changed: an
 * answer that has nothing to add is the one it always was.
 */
export const phonesAnswer = (phones) =>
  (phones.kept?.length || phones.off?.length || phones.back?.length || phones.pins_to_set?.length
    ? { phones: { emergency_only: phones.kept ?? [], switched_off: phones.off ?? [], back: phones.back ?? [], pins_to_set: phones.pins_to_set ?? [] } }
    : {});

/**
 * A login has been switched off: everything that person could still use goes
 * with it.
 *
 * Their sessions, remembered browsers, browsers that place their calls
 * (endAllSessions sees to those), any reset link and any code to set a
 * softphone up are ended, so
 * switching the login on again next year does not bring back a session left
 * open on somebody else's computer. The PIN of their own mailbox is replaced by one nobody knows, and
 * the old one kept for the way back: a mailbox opens from any phone, with a
 * number and a PIN the person still remembers.
 *
 * Their line, its number, forwarding, messages, recordings and 911
 * registrations are untouched, and no call in progress is cut.
 *
 * Called when the row already says so.
 */
export async function suspendPerson(req, user) {
  if (!user.tenant_id) return {};
  const lines = linesOf(user);
  const phones = db.transaction(() => {
    spendResetToken('user', user.id);
    forgetAllDevices({ id: user.id });
    endAllSessions({ actor: 'user', actorId: user.id, reason: 'revoked' });
    db.prepare('DELETE FROM setup_codes WHERE used_at IS NULL AND device_id IN (SELECT id FROM devices WHERE user_id = ?)').run(user.id);
    return takeOff(user.tenant_id, { lines: lines.map((l) => l.id), userId: user.id });
  })();
  const pins = await holdPins(user);
  sweepHotDesks();
  return settled(req, {
    tenantId: user.tenant_id, entity: 'user', entityId: user.id, who: `${user.name}'s login`, phones,
    detail: { person: user.email, lines: lines.map((l) => l.number), ...(pins ? { mailboxes_closed: pins } : {}) },
  });
}

/** And on again: the phones that went off with it, and the PIN they had. */
export async function restorePerson(req, user) {
  if (!user.tenant_id) return {};
  const phones = { back: bringBack(user.tenant_id), pins_to_set: await returnPins(user) };
  return settled(req, {
    tenantId: user.tenant_id, entity: 'user', entityId: user.id, who: `${user.name}'s login`, phones,
    detail: { person: user.email },
  });
}

/** One or more lines have been switched off. Called when the rows already say so. */
export function linesSwitchedOff(req, { tenantId, lines, entity = 'extension', entityId }) {
  const phones = db.transaction(() => takeOff(tenantId, { lines: lines.map((l) => l.id) }))();
  const numbers = lines.map((l) => l.number);
  return settled(req, {
    tenantId, entity, entityId, who: `Extension ${numbers.join(', ')}`, phones, detail: { lines: numbers },
  });
}

/**
 * Lines have been switched on, handed to somebody else, or a phone moved:
 * whatever that brings back into service.
 */
export function linesChanged(req, { tenantId, entity, entityId }) {
  const phones = { back: db.transaction(() => bringBack(tenantId))() };
  return phones.back.length ? settled(req, { tenantId, entity, entityId, phones }) : phones;
}

// ------------------------------------------------------- the mailbox PIN ---

const boxesOf = (user) =>
  db
    .prepare(
      `SELECT b.* FROM voicemail_boxes b JOIN extensions e ON e.id = b.extension_id
        WHERE e.user_id = ? AND e.tenant_id = ? ORDER BY b.id`,
    )
    .all(user.id, user.tenant_id);

/** The PIN itself, whatever it is stored as. */
const pinIn = (stored) => {
  try {
    return decrypt(stored);
  } catch {
    return null;
  }
};

const newPin = (box) => {
  for (;;) {
    const pin = randomPin(PIN_DIGITS);
    if (!weakPin(pin, { mailbox: box.mailbox })) return pin;
  }
};

/** The switch may be out of reach, and that is no reason to leave a login on. Said in the log, and the sync carries it. */
async function setPin(box, pin) {
  const { warning } = await applyMailboxPin(box, pin);
  if (warning) console.error(`[voicemail] mailbox ${box.mailbox} on tenant ${box.tenant_id}: ${warning}`);
  return db.prepare('SELECT pin FROM voicemail_boxes WHERE id = ?').get(box.id).pin;
}

async function holdPins(user) {
  const closed = [];
  for (const box of boxesOf(user)) {
    try {
      const held = db.prepare('SELECT * FROM voicemail_pins_held WHERE box_id = ?').get(box.id);
      if (held?.stand_in && pinIn(held.stand_in) === pinIn(box.pin)) continue;
      // Written before the PIN is changed: the other way round, a process that
      // stopped in between would have lost the PIN the person had.
      db.prepare("INSERT OR REPLACE INTO voicemail_pins_held (box_id, pin, stand_in) VALUES (?, ?, '')").run(box.id, box.pin);
      const standIn = await setPin(box, newPin(box));
      db.prepare('UPDATE voicemail_pins_held SET stand_in = ? WHERE box_id = ?').run(standIn, box.id);
      closed.push(box.mailbox);
    } catch (err) {
      console.error(`[voicemail] the PIN of mailbox ${box.mailbox} on tenant ${box.tenant_id} could not be replaced: ${err.message}`);
    }
  }
  return closed.length ? closed : null;
}

/**
 * Gives back the PINs. One changed by an administrator meanwhile is kept, and
 * one that is now refused as too easy to guess is not given back: those
 * mailboxes are returned, for somebody to choose a new PIN.
 */
async function returnPins(user) {
  const unset = [];
  for (const box of boxesOf(user)) {
    const held = db.prepare('SELECT * FROM voicemail_pins_held WHERE box_id = ?').get(box.id);
    if (!held) continue;
    try {
      if (held.stand_in && pinIn(held.stand_in) === pinIn(box.pin)) {
        const pin = pinIn(held.pin);
        if (pin === null || weakPin(pin, { mailbox: box.mailbox })) unset.push(box.mailbox);
        else await setPin(box, pin);
      }
      db.prepare('DELETE FROM voicemail_pins_held WHERE box_id = ?').run(box.id);
    } catch (err) {
      unset.push(box.mailbox);
      console.error(`[voicemail] the PIN of mailbox ${box.mailbox} on tenant ${box.tenant_id} could not be given back: ${err.message}`);
    }
  }
  return unset;
}

// ------------------------------------------------- the ones from before ---

/**
 * The phones in full service on a line that is switched off, or on the line of
 * somebody whose login is: they can still ring any number on the account's
 * bill, while the line itself is out of service.
 *
 * Only those from before this file existed, or put there some way it does not
 * see. A device filed to a login that is off is not one: the switch does not
 * know it at all, which for a desk phone means it cannot reach 911 either, so
 * those are here too and say which they are (`calls_out`).
 */
export function phonesOnDarkLines(tenantId) {
  return db
    .prepare(
      `SELECT d.id, d.label, d.kind, d.user_id, d.extension_id, e.number
         FROM devices d LEFT JOIN extensions e ON e.id = d.extension_id
        WHERE d.tenant_id = ? AND d.status = 'active' AND d.kind != 'test_phone' ORDER BY e.number, d.label, d.id`,
    )
    .all(Number(tenantId))
    .map((d) => ({ d, why: whyOff(d) }))
    .filter(({ d, why }) => why && (EMERGENCY_KINDS.includes(d.kind) || !whyOff({ user_id: d.user_id })))
    .map(({ d, why }) => ({
      device_id: d.id,
      label: d.label,
      kind: d.kind,
      extension: d.number ?? null,
      person: why.person ?? null,
      because: why.because,
      calls_out: !whyOff({ user_id: d.user_id }),
      can_stay: EMERGENCY_KINDS.includes(d.kind),
    }));
}

/**
 * Does for those what switching the line off now would have done, when the
 * administrator asks for it.
 */
export function settleDarkLines(tenantId) {
  const listed = phonesOnDarkLines(tenantId);
  return db.transaction(() => {
    const kept = [];
    const off = [];
    for (const p of listed) {
      db.prepare('UPDATE devices SET status = ?, disabled_by = ? WHERE id = ? AND tenant_id = ?')
        .run(p.can_stay ? EMERGENCY_ONLY : 'disabled', p.because, p.device_id, Number(tenantId));
      (p.can_stay ? kept : off).push({ id: p.device_id, label: p.label, kind: p.kind, line: p.extension });
    }
    return { kept, off };
  })();
}
