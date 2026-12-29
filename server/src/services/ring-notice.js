import { db } from '../db/index.js';
import { openStreams, publish } from '../lib/live-stream.js';
import { callWatch, isPublic } from './call-watch.js';
import { CrmLookup } from './connectors/contacts.js';
import { justCalled911, mayBeDispatcher } from './protected-calls.js';

/**
 * Who is calling, on the open page of the person whose phone is ringing.
 *
 * A notice and nothing else. It is told of what services/call-watch.js already
 * knows, after the switch's own event has been dealt with: it asks the switch
 * nothing, sends it nothing, and a call rings exactly as long and as loud
 * without it. Whatever goes wrong here is written in the log and is the end of it.
 *
 * Only for somebody who switched it on, and only for calls that ring a phone on
 * a line of their own. Never for 911, 933, 988 or 711, which call-watch says
 * nothing of; never for a call that may be a dispatcher ringing back; and for
 * nothing at all while the person is on the phone and somebody on the account
 * has just called 911, because that may be the call they are on.
 *
 * What is told is always the whole of what rings at that moment, so that a
 * page that missed a word is right again with the next one, and an empty list
 * is how it hears that nothing rings any more.
 *
 * A browser that places calls for somebody (lib/calling-browsers.js) is told the
 * same of the same calls. It asked for that itself by having its connection open,
 * so what its person chose for the pages of the portal is not asked for it.
 */

const lastTen = (n) => String(n ?? '').replace(/\D/g, '').slice(-10);

const wants = (personId, tenantId, to) => {
  const row = db.prepare("SELECT ring_notice FROM users WHERE id = ? AND tenant_id = ? AND status = 'active'").get(personId, tenantId);
  return Boolean(row && (to === 'browsers' || row.ring_notice));
};

/** Whether this is a call to say nothing of. Of one whose beginning was not heard nobody knows which number it rang. */
function notToBeTold(ring, tenantId, onCall) {
  if (isPublic(ring.fromNumber)) return true;
  const lately = justCalled911(tenantId);
  if (!lately) return false;
  if (onCall || !ring.to) return true;
  return ring.direction === 'inbound' && mayBeDispatcher({ tenantId, began: Date.parse(ring.at), number: ring.to, lineIds: [ring.lineId] });
}

/** The name this number has in the account's own Directory. */
function shared(tenantId, number) {
  const digits = String(number ?? '').replace(/\D/g, '');
  if (!digits) return '';
  const same = digits.length >= 10
    ? db.prepare('SELECT name FROM shared_contacts WHERE tenant_id = ? AND length(number) >= 10 AND substr(number, -10) = ? ORDER BY id LIMIT 1').get(tenantId, lastTen(digits))
    : db.prepare('SELECT name FROM shared_contacts WHERE tenant_id = ? AND number = ? ORDER BY id LIMIT 1').get(tenantId, digits);
  return same?.name ?? '';
}
const colleague = (tenantId, number) =>
  db.prepare('SELECT display_name FROM extensions WHERE tenant_id = ? AND number = ?').get(tenantId, String(number))?.display_name ?? '';

export class RingNotices {
  #watch;
  #publish;
  #crm;
  #open;
  #said = new Map(); // where and which person -> what was told there last

  constructor({ watch = callWatch, tell = publish, open = openStreams, crm = new CrmLookup() } = {}) {
    this.#open = open;
    this.#watch = watch;
    this.#publish = tell;
    this.#crm = crm;
  }

  /** Starts listening. Answers how to stop. */
  start() {
    // Not in the switch's own event: that one goes on, and this comes after it.
    return this.#watch.onChange((personId) => setImmediate(() => this.look(personId)));
  }

  /** What rings for this person that they may be told of, as their page is told it, or a browser that places their calls. */
  now(personId, tenantId, to = 'pages') {
    if (!wants(personId, tenantId, to)) return [];
    const { tenantId: theirs, ringing, onCall } = this.#watch.stateOf(personId);
    if (theirs !== tenantId) return [];
    return ringing
      .filter((r) => !notToBeTold(r, tenantId, onCall))
      .map((r) => ({
        call: r.call,
        line: r.line,
        number: r.fromNumber,
        name: r.direction === 'inbound' ? shared(tenantId, r.fromNumber) || r.fromName : colleague(tenantId, r.fromNumber) || r.fromName,
        direction: r.direction,
        via: r.via,
        at: r.at,
        contacts: r.direction === 'inbound' ? this.#crm.known(tenantId, r.fromNumber) : [],
      }));
  }

  /**
   * For a browser that has just opened its connection: what rings now. It is
   * remembered as told, or it would never hear that it stopped.
   */
  onOpening(personId, tenantId) {
    const ringing = this.now(personId, tenantId, 'browsers');
    if (ringing.length) this.#said.set(`browsers ${personId}`, { tenantId, text: '' });
    for (const r of ringing) this.lookUp(personId, tenantId, r, 'browsers');
    return ringing;
  }

  look(personId) {
    for (const to of ['pages', 'browsers']) this.#look(personId, to);
  }

  #look(personId, to) {
    try {
      const { tenantId } = this.#watch.stateOf(personId);
      const key = `${to} ${personId}`;
      const last = this.#said.get(key);
      // Nobody has one open, or nothing has been said and there is nothing to say.
      if (!this.#open(to) && !last) return;
      const tenant = tenantId ?? last?.tenantId;
      if (!tenant) return;
      const ringing = tenantId ? this.now(personId, tenantId, to) : [];
      const text = JSON.stringify(ringing.map((r) => [r.call, r.line, r.at]));
      if (text === (last?.text ?? '[]')) return;
      const heard = this.#publish({ tenantId: tenant, userIds: [personId], event: 'ring', data: { ringing }, to });
      if (!ringing.length) this.#said.delete(key);
      else this.#said.set(key, { tenantId: tenant, text });
      // The number is there. A name from the CRM comes when it comes, and only
      // if somebody has it open to see it.
      if (heard) for (const r of ringing) this.lookUp(personId, tenant, r, to);
    } catch (err) {
      console.error(`[ring] ${to === 'pages' ? 'a page' : 'a browser'} could not be told who is calling: ${err.message}`);
    }
  }

  /** Asks the CRM who this is, where it is worth asking, and tells them when it says. */
  async lookUp(personId, tenantId, ring, to) {
    try {
      if (ring.direction !== 'inbound' || this.#crm.settled(tenantId, ring.number)) return;
      const contacts = await this.#crm.find(tenantId, ring.number);
      // Answered or gone meanwhile, or it may not be told any more.
      if (!contacts.length || !this.now(personId, tenantId, to).some((r) => r.call === ring.call && r.line === ring.line)) return;
      this.#publish({ tenantId, userIds: [personId], event: 'ring.contact', data: { call: ring.call, line: ring.line, contacts }, to });
    } catch (err) {
      console.error(`[ring] who is calling could not be looked up: ${err.message}`);
    }
  }
}

export const ringNotices = new RingNotices();
