import net from 'node:net';
import os from 'node:os';
import { db } from '../db/index.js';
import { FORWARD_FIELDS } from './forwarding.js';
import { HttpError } from './http.js';
import { holderOf } from './numbering.js';
import { TEST_PHONE, isTestPhone } from './ring-set.js';
import { registrarHost } from './sip.js';

/**
 * Who a test phone may call.
 *
 * An extension on its own account whose calls stay on the account, or *97, its
 * line's own voicemail. A list of what is allowed and not of what is
 * forbidden, so a number nobody thought of is refused.
 *
 * Kept twice, and the second time is the one that holds:
 *
 *   allowedCall is asked by the portal before a packet is sent, and says in
 *   words why not;
 *
 *   the switch gives a test phone a context of its own (renderTestPhones in
 *   services/asterisk.js) that has these numbers in it and nothing else. The
 *   portal cannot see a handset's own menu: a desk phone with forwarding set
 *   on itself answers a call with "try this number instead", and the switch
 *   used to dial it, 911 included. And a SIP account works in any program
 *   that has its password, whatever the portal's own phone would refuse.
 *
 * Both read the same list from here, so they cannot come to disagree.
 */

const NEVER = new Set(['911', '933', '988', '711', '112', '999', '000']);

/** Why a call to this line could leave the building, or ''. */
function leadsOutside(tenantId, number, seen = new Set()) {
  if (seen.has(number)) return '';
  seen.add(number);
  const line = db.prepare('SELECT * FROM extensions WHERE tenant_id = ? AND number = ?').get(Number(tenantId), number);
  if (!line) return `${number} is not an extension.`;
  if (line.assigned_type !== 'user') return `${number} sends its calls somewhere else instead of ringing a phone.`;
  for (const field of ['call_forward', ...FORWARD_FIELDS]) {
    const to = String(line[field] ?? '').trim();
    if (!to) continue;
    // Only another extension can be followed to its end from here. A group, a
    // queue or a menu can lead anywhere, so it counts as outside.
    if (!/^\d{2,6}$/.test(to) || holderOf(tenantId, to)?.table !== 'extensions') return `${number} forwards its calls on, to somewhere that may be outside.`;
    const why = leadsOutside(tenantId, to, seen);
    if (why) return `${number} forwards to ${to}. ${why}`;
  }
  return '';
}

/** Why a test phone may not call this extension, or ''. */
function refusal(tenantId, line) {
  if (line.status !== 'active') return `${line.number} is out of service.`;
  if (!['user', 'virtual'].includes(line.kind)) return `${line.number} is not a line for talking on.`;
  const outside = leadsOutside(tenantId, String(line.number));
  return outside && `${outside} A virtual phone never makes a call that could leave the account.`;
}

const emergencyLike = (digits) => NEVER.has(digits) || /^[2-9]11$/.test(digits) || /^[019]*(911|933|988)$/.test(digits);

/** The extensions the switch lets this account's test phones call. */
export const testCallable = (tenantId) =>
  new Set(
    db.prepare('SELECT number, status, kind FROM extensions WHERE tenant_id = ?').all(Number(tenantId))
      .filter((line) => /^\d{2,6}$/.test(line.number) && !emergencyLike(line.number) && !refusal(tenantId, line))
      .map((line) => String(line.number)),
  );

/** The number a virtual phone may dial, or an error saying why not. */
export function allowedCall(device, typed) {
  // A real device's account is an ordinary phone's: from there the switch
  // follows a forward wherever the handset that was rung says to, and there is
  // no telling before the call that one will.
  if (!isTestPhone(device)) {
    throw new HttpError(422, 'A virtual phone standing in for a real device takes calls and does not make them. To try a call from it, make a test phone like it: the switch keeps those on the account.');
  }
  const number = String(typed ?? '').trim();
  if (emergencyLike(number.replace(/\D/g, ''))) {
    throw new HttpError(422, `A virtual phone never calls emergency or three-digit service numbers, so ${number} was not dialled. To test 911 from a phone, dial 933 on the real one.`);
  }
  if (number === '*97') return number;
  if (!/^\d{2,6}$/.test(number)) {
    throw new HttpError(422, 'A virtual phone only calls an extension on this account, or *97 for voicemail. It never calls outside numbers.');
  }
  const own = device.extension_id ? db.prepare('SELECT number FROM extensions WHERE id = ?').get(device.extension_id)?.number : null;
  if (number === String(own)) throw new HttpError(422, `${number} is this phone’s own line. Call another extension.`);
  const holder = holderOf(device.tenant_id, number);
  if (holder?.table !== 'extensions') {
    throw new HttpError(422, holder
      ? `${number} is ${holder.description}. A virtual phone only calls an extension, because the others can lead outside.`
      : `${number} is not an extension on this account.`);
  }
  const why = refusal(device.tenant_id, db.prepare('SELECT number, status, kind FROM extensions WHERE id = ?').get(holder.id));
  if (why) throw new HttpError(422, why);
  return number;
}

/** Whether an account has a test phone the switch knows. Without one its files are written as they always were. */
export const hasTestPhones = (tenantId) =>
  Boolean(db.prepare(`SELECT 1 FROM devices WHERE tenant_id = ? AND kind = '${TEST_PHONE}' AND status = 'active'`).get(Number(tenantId)));

/** An address that means "this machine". */
export const LOOPBACK = /^(localhost|127\.|::1$|\[::1\]$)/i;

/** This machine's own addresses. Link-local ones are left out: nothing is reached by one without saying which card. */
export const ownAddresses = () =>
  [...new Set(Object.values(os.networkInterfaces()).flat().map((i) => i.address).filter((a) => net.isIP(a) && !/^(fe80:|169\.254\.)/i.test(a)))].sort();

/**
 * The addresses a test phone can sign in from, or null where that is not
 * known.
 *
 * Only this portal plugs one in, so with the switch on the same machine, which
 * is almost every install, that is the machine's own addresses and nothing
 * else: 127.0.0.1, or its network address where the switch listens only there,
 * or the one phones are given where that is a plain address.
 *
 * With the switch somewhere else the address it sees this portal at cannot be
 * told from here, and guessing would turn test phones off. Its context is then
 * what holds: the most its password is good for is ringing a colleague.
 */
export function testPhoneAddresses() {
  const at = String(process.env.VIRTUAL_PHONE_SWITCH || process.env.AMI_HOST || '127.0.0.1').trim();
  const own = ownAddresses();
  if (!LOOPBACK.test(at) && !own.includes(at)) return null;
  const given = registrarHost().host;
  return [...new Set(['127.0.0.1', '::1', ...own, ...(net.isIP(given) ? [given] : [])])].sort();
}
