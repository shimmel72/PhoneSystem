import crypto from 'node:crypto';
import { db } from '../db/index.js';
import { HttpError } from './http.js';
import { audit } from './audit.js';
import { FEATURE_CODES } from './feature-codes.js';
import { holderOf, parkedNumbers } from './numbering.js';
import { isPlainUser, ownLineNumbers } from './own-lines.js';
import { devicesOnLine, realDevices, silenced } from './ring-set.js';
import { emergencyNumberIn, withoutHideCode, serviceNumber } from './service-numbers.js';
import { publish } from './live-stream.js';
import { countHit } from '../middleware/throttle.js';
import { asterisk } from '../services/asterisk.js';

/**
 * Click to call: a person's own phone rings, and when they pick it up the
 * number they chose is called from it.
 *
 * The call runs in the account's own part of the dialplan, exactly as if it
 * had been dialled on that phone, so the outbound rules, limits, caller ID and
 * recording are the ones that phone always has. What is decided here is only
 * which phone may be rung for whom, and which numbers are never placed this
 * way.
 *
 * Emergency numbers are never placed. The phone that rings may not be the one
 * in front of the person, and it would send the address of wherever *it* is.
 * And a plain user may ring only their own phones: until this was here, any
 * employee could make a colleague's desk phone dial 911, with the colleague's
 * name and address on the call.
 */

/** How long the person's own phone rings. */
const RING_MS = 25_000;
/** How long the end of a call is kept for whoever placed it to ask about. */
const KEEP_MS = 10 * 60_000;
const PER_MINUTE = 10;
const PER_DAY = 200;

/** Kinds of device nobody can pick up and speak into. */
const NOT_A_PHONE = new Set(['fax_ata', 'paging']);

export const CALL_STATES = {
  ringing: 'Your phone is ringing. Pick it up to place the call.',
  answered: 'You picked up. The call is being placed on your phone.',
  busy: 'Your phone was busy, so the call was not placed.',
  no_answer: 'Your phone rang and was not picked up, so the call was not placed.',
  not_connected: 'Your phone could not be reached, so the call was not placed.',
  unknown: 'The phone system did not say what became of this call.',
};

/** The calls placed here and how they ended. In memory: it is a minute's news, and the call record is the history. */
const placed = new Map();

const ownerOf = ({ user }) => `${user.is_staff ? 'staff' : 'user'}:${user.id}`;
/** Who may ask how a call went. A browser with a key of its own is told of the calls it placed, not of its person's others. */
const askedBy = (req) => (req.callingBrowser ? `browser:${req.callingBrowser.id}` : ownerOf(req));

/**
 * A number as typed or copied, as the digits a keypad would send. Star codes
 * go through as they are.
 */
export function numberToCall(raw) {
  const typed = String(raw ?? '').trim();
  if (/;ext=|\d\s*(?:x|ext\.?|extension)\s*\d+$/i.test(typed)) {
    throw new HttpError(422, 'Enter the number without its extension, and key the extension in when they answer.');
  }
  // Only the marks people write between digits. A line break is not one of
  // them, and stays to be refused.
  const number = typed.replace(/[ \u00a0().\-\u2010-\u2015]/g, '');
  if (!/^(?:\*67)?\+?[0-9*#]{2,32}$/.test(number)) throw new HttpError(422, 'Enter a number to call, digits only.');
  return number;
}

/** Area code and exchange as they are given out, so that neither is ever 911; and a number of any country with its code. */
const AT_HOME = /^1?[2-9](?!11)\d\d[2-9](?!11)\d{6}$/;
const worldwide = (digits) => (digits.startsWith('1') ? digits.length === 11 && AT_HOME.test(digits) : /^[2-9]\d{7,14}$/.test(digits));

/**
 * A whole telephone number of somebody outside, and nothing else: what a browser
 * with a key of its own may ask for. No star code, no extension, and no short
 * number of any kind, so there is no way of writing 911 that gets past it. The
 * pages of the portal hold a pressed number to the same (web/src/lib/dial.ts).
 */
export function outsideNumber(raw) {
  const number = numberToCall(raw);
  const digits = number.replace(/^\+/, '');
  const whole = /^\d+$/.test(digits) && (
    number.startsWith('+') ? worldwide(digits) : AT_HOME.test(digits) || (digits.startsWith('011') && worldwide(digits.slice(3)))
  );
  if (whole && !emergencyNumberIn(number)) return number;
  throw new HttpError(422, 'Only a whole telephone number, with its area code, is called from here. Dial 911 and other short numbers on the phone itself.');
}

/** Refuses every form of 911 and its kind, unless it is a number the account gave to something of its own. */
function assertNotEmergency(tenantId, number) {
  const emergency = emergencyNumberIn(number);
  if (!emergency) return;
  // Extension 1911, or 112, is somebody's phone. 911, 9911, 933, 988 and 711
  // never are: the switch answers those before anything of the account's.
  const asked = withoutHideCode(number);
  const digits = asked.replace(/\D/g, '');
  const theirs =
    !asked.startsWith('+') &&
    serviceNumber(digits)?.handling !== 'first' &&
    (holderOf(tenantId, digits) || parkedNumbers(tenantId).has(digits));
  if (theirs) return;
  throw new HttpError(
    422,
    `${emergency} is never dialled for you. Dial it on the phone in front of you, so that the call carries the address you are at.`,
  );
}

/** The phones on a line that can be rung for a call: the ones somebody can pick up and speak into. */
const phonesOn = (tenantId, line) => realDevices(devicesOnLine(tenantId, line)).filter((d) => !NOT_A_PHONE.has(d.kind));

/**
 * What a person can call from by pressing a number in the portal: the line to
 * use where they have not chosen, and every phone they may choose. For the
 * person asking and nobody else, whatever their role: an administrator may ring
 * any line on the account through the API, and a button that did it would ring
 * a colleague's desk.
 *
 * A line they hold comes with everything on it. Of a line that is not theirs,
 * and rings on a phone they carry, only that phone.
 */
export function ownPhones(user) {
  if (user.is_staff || !user.tenant_id) return { line: null, lines: [], phones: [] };
  const lines = db
    .prepare(
      `SELECT number, user_id = @user AS held FROM extensions
        WHERE tenant_id = @tenant AND status = 'active'
          AND (user_id = @user OR id IN (SELECT extension_id FROM devices WHERE tenant_id = @tenant AND user_id = @user AND extension_id IS NOT NULL))
        ORDER BY held DESC, CAST(number AS INTEGER), id`,
    )
    .all({ user: Number(user.id), tenant: Number(user.tenant_id) });
  const carried = new Set(
    db.prepare('SELECT id FROM devices WHERE tenant_id = ? AND user_id = ?').all(Number(user.tenant_id), Number(user.id)).map((d) => d.id),
  );
  const phones = lines.flatMap((l) =>
    phonesOn(user.tenant_id, l.number)
      .filter((d) => l.held || carried.has(d.id))
      .map((d) => ({ id: d.id, label: d.label || 'Phone', kind: d.kind, line: String(l.number) })),
  );
  return { line: lines.find((l) => l.held)?.number ?? null, lines: lines.map((l) => String(l.number)), phones };
}

/**
 * The phone to ring: the one asked for, or the first that is connected now.
 * A phone the switch has lost touch with comes after the ones that answer it,
 * and an app on Do Not Disturb after everything else.
 */
async function phoneFor(tenant, line, deviceId) {
  const phones = phonesOn(tenant.id, line);
  if (deviceId && !phones.some((d) => d.id === deviceId)) {
    throw new HttpError(422, `That phone is not on extension ${line}, or is switched off. Pick another.`);
  }
  if (!phones.length) throw new HttpError(409, `No phone is set up on extension ${line}, so there is nothing to ring.`);

  const seen = new Map((await asterisk().listRegistrations([tenant.id])).map((r) => [r.endpoint, r]));
  const rank = (d) => {
    const r = seen.get(d.sip_username);
    if (!r || !(r.registered || r.contact)) return null;
    return (silenced(d) ? 2 : 0) + (r.state === 'Reachable' ? 0 : 1);
  };
  const ready = phones
    .filter((d) => (!deviceId || d.id === deviceId) && rank(d) !== null)
    .sort((a, b) => rank(a) - rank(b) || a.id - b.id);
  if (!ready.length) {
    throw new HttpError(
      409,
      deviceId
        ? 'That phone is not connected right now. Check that it is on and signed in, or pick another.'
        : `None of the phones on extension ${line} is connected right now. Check that one is on and signed in, then try again.`,
    );
  }
  return ready[0];
}

/**
 * Click-to-call can dial the codes that answer a call ringing somewhere else,
 * and a parking slot, so it can take a dispatcher's call away from the phone
 * they are ringing back. A person can still do either from a phone, where
 * they are there to talk.
 */
async function assertTakesNoEmergencyCall(tenantId, number) {
  const pickup = [FEATURE_CODES.pickup_direct, FEATURE_CODES.pickup_any_group].some((code) => number.startsWith(code));
  const parked = pickup ? null : (await asterisk().listParkedCalls([tenantId])).find((p) => p.slot === number);
  if (!pickup && !parked) return;
  const channels = await asterisk().listChannels(parked ? null : [tenantId]);
  if (channels.some((c) => c.end_refused && (parked ? c.uniqueid === parked.uniqueid : c.state !== 'Up'))) {
    throw new HttpError(409, 'That call is, or may be, an emergency one, so it cannot be collected from here. Dial the code on a phone to answer it.');
  }
}

const shown = (c) => ({ call_id: c.id, state: c.state, message: CALL_STATES[c.state], from: c.line, to: c.to, device: c.device });

/**
 * Rings `line`'s phone and calls `to` when it is picked up. Every way of
 * placing a call for somebody comes through here.
 */
export async function placeCall({ req, tenant, line, to, deviceId = null }) {
  const number = numberToCall(to);
  assertNotEmergency(tenant.id, number);
  if (isPlainUser(req) && !ownLineNumbers(req.user.id, tenant.id).includes(line)) {
    throw new HttpError(403, `Extension ${line} is not yours. You can only place calls from your own phone.`);
  }
  const ext = db.prepare('SELECT id FROM extensions WHERE tenant_id = ? AND number = ?').get(tenant.id, line);
  if (!ext) throw new HttpError(404, `Extension ${line} is not on this account`);
  if (!asterisk().connected) {
    throw new HttpError(503, 'The phone system is not answering the portal right now, so the call was not placed. Dial it on your phone.');
  }
  await assertTakesNoEmergencyCall(tenant.id, number);

  const now = Date.now();
  for (const [id, c] of placed) if (c.at < now - KEEP_MS) placed.delete(id);
  if ([...placed.values()].some((c) => c.tenantId === tenant.id && c.line === line && c.state === 'ringing')) {
    throw new HttpError(409, `Extension ${line} is already being rung for another call. Pick that one up, or wait until it stops.`);
  }

  const phone = await phoneFor(tenant, line, deviceId);

  const owner = ownerOf(req);
  for (const [name, limit, windowMs, said] of [
    ['click-call-minute', PER_MINUTE, 60_000, 'That is a lot of calls in one minute. Wait a moment and try again.'],
    ['click-call-day', PER_DAY, 86_400_000, `That is ${PER_DAY} calls placed from the portal in a day, which is as many as it will place. Dial on your phone instead.`],
  ]) {
    if (!countHit({ name, limit, windowMs }, owner).allowed) throw new HttpError(429, said);
  }

  const call = {
    id: crypto.randomUUID(), at: now, owner: askedBy(req), tenantId: tenant.id, line, to: number,
    device: { id: phone.id, label: phone.label || phone.sip_username }, state: 'ringing',
  };
  // Before the switch is asked, or two clicks at once both find the line free.
  placed.set(call.id, call);
  let result;
  try {
    result = await asterisk().originate({ tenantId: tenant.id, from: line, to: number, device: phone.sip_username, timeoutMs: RING_MS });
  } catch (err) {
    placed.delete(call.id);
    console.error(`[click-call] ${err.message}`);
    throw new HttpError(503, 'The phone system did not take the call. Try again in a moment, or dial it on your phone.');
  }
  const { outcome, ...answer } = result;
  audit(req, {
    action: 'call.originated',
    entity: 'extension',
    entityId: ext.id,
    tenantId: tenant.id,
    detail: { from: line, to: number, device: call.device.label, ...(req.callingBrowser ? { asked_from: req.callingBrowser.name } : {}) },
  });
  if (!answer.success) call.state = 'not_connected';
  const reply = { ...answer, ...shown(call), message: answer.success ? CALL_STATES.ringing : answer.message || CALL_STATES.not_connected };
  outcome?.then((state) => {
    if (call.state !== 'ringing') return;
    call.state = state in CALL_STATES ? state : 'unknown';
    // To the open page of whoever pressed the number, and to nobody else's.
    if (!req.user.is_staff && !req.apiKey && !req.callingBrowser) publish({ tenantId: tenant.id, userIds: [req.user.id], event: 'click.result', data: shown(call) });
  });
  return reply;
}

/** What became of a call, for the person who placed it and nobody else. */
export function placedCall({ req, id }) {
  const call = placed.get(String(id));
  if (!call || call.owner !== askedBy(req) || call.at < Date.now() - KEEP_MS) {
    throw new HttpError(404, 'That call is not one you placed in the last ten minutes. Look in Call history.');
  }
  return shown(call);
}
