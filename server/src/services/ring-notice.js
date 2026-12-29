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
 */

const lastTen = (n) => String(n ?? '').replace(/\D/g, '').slice(-10);

const wants = (personId, tenantId) =>
  Boolean(db.prepare("SELECT 1 FROM users WHERE id = ? AND tenant_id = ? AND ring_notice = 1 AND status = 'active'").get(personId, tenantId));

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
  #said = new Map(); // person -> what their page was told last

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

  /** What rings for this person that they may be told of, as their page is told it. */
  now(personId, tenantId) {
    if (!wants(personId, tenantId)) return [];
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

  look(personId) {
    try {
      const { tenantId } = this.#watch.stateOf(personId);
      const last = this.#said.get(personId);
      // Nobody has a page open, or nothing has been said and there is nothing to say.
      if (!this.#open() && !last) return;
      const tenant = tenantId ?? last?.tenantId;
      if (!tenant) return;
      const ringing = tenantId ? this.now(personId, tenantId) : [];
      const text = JSON.stringify(ringing.map((r) => [r.call, r.line, r.at]));
      if (text === (last?.text ?? '[]')) return;
      const heard = this.#publish({ tenantId: tenant, userIds: [personId], event: 'ring', data: { ringing } });
      if (!ringing.length) this.#said.delete(personId);
      else this.#said.set(personId, { tenantId: tenant, text });
      // The number is there. A name from the CRM comes when it comes, and only
      // if somebody has the page open to see it.
      if (heard) for (const r of ringing) if (r.direction === 'inbound' && !this.#crm.settled(tenant, r.number)) this.#ask(personId, tenant, r);
    } catch (err) {
      console.error(`[ring] a page could not be told who is calling: ${err.message}`);
    }
  }

  async #ask(personId, tenantId, ring) {
    try {
      const contacts = await this.#crm.find(tenantId, ring.number);
      // Answered or gone meanwhile, or it may not be told any more.
      if (!contacts.length || !this.now(personId, tenantId).some((r) => r.call === ring.call && r.line === ring.line)) return;
      this.#publish({ tenantId, userIds: [personId], event: 'ring.contact', data: { call: ring.call, line: ring.line, contacts } });
    } catch (err) {
      console.error(`[ring] who is calling could not be looked up: ${err.message}`);
    }
  }
}

export const ringNotices = new RingNotices();
