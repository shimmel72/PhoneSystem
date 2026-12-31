import { db } from '../db/index.js';
import { SERVICE_NUMBERS } from '../lib/service-numbers.js';
import { AI_ENDPOINT } from './ai-receptionist.js';

/**
 * Who is ringing and who is talking, right now.
 *
 * The switch says so as it happens: a phone is being rung (DialBegin), it
 * stopped (DialEnd), it was picked up (Newstate), it hung up (Hangup). This
 * listens to that and keeps it in memory. It writes no table, sends the switch
 * nothing and waits for nothing, so a call never depends on it.
 *
 * One call from outside can ring twelve phones, be sent on to a queue and be
 * passed to a colleague, and each of those is a call record of its own. The
 * switch gives everything that belongs together one number, the Linkedid, and
 * that is what is counted by here.
 *
 *   ringing   one entry for each call and line, however many phones the line has.
 *             Only calls that ring by themselves: a phone the portal rings
 *             because its owner pressed Call is not somebody calling them.
 *   on a call any phone of the person's is up, whoever placed the call.
 *
 * "The person" is whoever holds the line the phone is on, or whoever is signed
 * in to it where it is a shared one. The portal's own test phone is nobody's:
 * nobody is sitting at it.
 *
 * 911, 933, 988 and 711 count as being on a call, and nothing here is ever
 * told to anybody as ringing for them: not a call from one of those numbers,
 * and not the call that tells the front desk 911 was dialled.
 */

const FORGET_AFTER_MS = 4 * 3_600_000;
// A call's record can come after its hangup, and asks which call it was.
const REMEMBER_MS = 120_000;
const SWEEP_MS = 60_000;

const PUBLIC = SERVICE_NUMBERS.filter((s) => s.handling === 'first').map((s) => s.number);
const PUBLIC_FORM = new RegExp(`^(?:\\+1?)?(?:${PUBLIC.join('|')})$`);
/** 911 and the others, as the switch answers them. Not 1911, which is an extension. */
export const isPublic = (number) => PUBLIC_FORM.test(String(number ?? '').trim());

/** The name in PJSIP/<name>-0000001f, or '' for anything else. */
const endpointOf = (channel) => /^PJSIP\/(.+)-[0-9a-f]+$/i.exec(String(channel ?? ''))?.[1] ?? '';
const isLocal = (channel) => /^Local\//.test(String(channel ?? ''));
/** Asterisk writes these where there is nothing to say. */
const said = (value) => (/^<?unknown>?$/i.test(String(value ?? '').trim()) ? '' : String(value ?? '').trim());

/** The phone a channel belongs to, with its line and its person. */
function phoneCalled(sipUsername) {
  return db
    .prepare(
      `SELECT d.id AS device_id, d.tenant_id, d.kind, e.id AS line_id, e.number AS line, e.user_id AS person_id
         FROM devices d LEFT JOIN extensions e ON e.id = COALESCE(d.hotdesk_extension_id, d.extension_id)
        WHERE d.sip_username = ?`,
    )
    .get(sipUsername) ?? null;
}

/** The ring group or queue on a number, so that whoever is rung can see why. */
function sharedNumber(tenantId, number) {
  for (const [table, kind] of [['ring_groups', 'ring_group'], ['queues', 'queue']]) {
    const row = db.prepare(`SELECT name FROM ${table} WHERE tenant_id = ? AND number = ?`).get(tenantId, number);
    if (row) return { kind, name: row.name };
  }
  return null;
}

export class CallWatch {
  #now;
  #findPhone;
  #findShared;
  #listeners = new Set();
  #lineListeners = new Set();
  #calls = new Map(); // every Linkedid it has had -> the call
  #channels = new Map(); // Uniqueid -> a channel that is there
  #gone = new Map(); // Uniqueid -> one that hung up a moment ago
  #people = new Map(); // person -> { tenantId, up: Set of channels, rings: Set }
  #lost = new Map(); // the Linkedid of a call that was up when the switch was lost -> when that was
  #primedAt = 0;
  #turn = 0;
  #swept = 0;

  constructor({ now = Date.now, findPhone = phoneCalled, findShared = sharedNumber } = {}) {
    this.#now = now;
    this.#findPhone = findPhone;
    this.#findShared = findShared;
  }

  /**
   * fn(personId, { tenantId, ringing, onCall }) whenever that changes for
   * somebody. Answers how to stop.
   *
   * `ringing` is a list: a second call can come in on top of the first.
   */
  onChange(fn) {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  /**
   * fn({ what, call, tenantId, lineId, line, personId, fromNumber, fromName,
   * to, direction, at }) when a line starts to ring and when it is answered:
   * `what` is 'ringing' or 'answered'. Once for a line however many phones it
   * has, and again only if it is rung again after having been answered.
   *
   * Only of a call heard from its beginning. After a restart nobody can say
   * whether it was told of before. Answers how to stop.
   */
  onLine(fn) {
    this.#lineListeners.add(fn);
    return () => this.#lineListeners.delete(fn);
  }

  /**
   * Whether a call may still be going on: one that is, or one that was when the
   * switch was lost and that nobody has been able to ask about since.
   */
  mayBeUp(linkedid) {
    return Boolean(this.#calls.get(linkedid)?.channels.size) || this.#lost.has(linkedid);
  }

  /** When the switch last said what was up, in milliseconds; 0 where it has not yet. */
  get primedAt() {
    return this.#primedAt;
  }

  /** What is going on for one person now. */
  stateOf(personId) {
    const p = this.#people.get(Number(personId));
    return {
      tenantId: p?.tenantId ?? null,
      onCall: Boolean(p?.up.size),
      ringing: [...(p?.rings ?? [])].map(({ call, lineId, line, fromNumber, fromName, to, direction, via, at }) => (
        { call: call.id, lineId, line, fromNumber, fromName, to, direction, via, at })),
    };
  }

  /**
   * Whether one of this person's calls is with 911, 933, 988 or 711, by the
   * number dialled or by how it reached them. Nothing outside the portal is told
   * of those (services/connectors/microsoft.js).
   */
  onQuietCall(personId) {
    return [...(this.#people.get(Number(personId))?.up ?? [])].some(
      (ch) => ch.quiet || ch.call.quiet || [...ch.call.channels].some((o) => isPublic(o.dialled) || /^9(?:911|933|988|711)$/.test(o.dialled)),
    );
  }

  /** Everybody ringing or on a call, for something that starts listening late. */
  peopleBusy() {
    return [...this.#people.keys()];
  }

  /** The call a channel belongs to, or belonged to until two minutes ago. '' when it is not known. */
  linkedidOf(uniqueid) {
    return (this.#channels.get(uniqueid) ?? this.#gone.get(uniqueid))?.linkedid ?? '';
  }

  /** Whether this channel was heard from its first moment, so that what is known of its call is all of it. */
  heard(uniqueid) {
    return Boolean((this.#channels.get(uniqueid) ?? this.#gone.get(uniqueid))?.whole);
  }

  /**
   * One event from the switch. Answers the lines that have now missed a call,
   * which is almost always none: [{ tenantId, lineId, line, fromNumber, fromName, at }].
   */
  event(e) {
    this.#sweep();
    const touched = new Set();
    let missed = [];
    switch (e?.Event) {
      case 'Newchannel':
        if (e.Uniqueid) this.#appear(e, { whole: true }, touched);
        break;
      case 'Newstate':
        this.#state(e, touched);
        break;
      case 'DialBegin':
        this.#rung(e, touched);
        break;
      case 'DialEnd':
        if (e.DialStatus === 'ANSWER') this.#lineSays('answered', this.#channels.get(e.DestUniqueid)?.ring);
        this.#ringOver(this.#channels.get(e.DestUniqueid), touched);
        if (e.Channel && e.DialStatus === 'ANSWER' && this.#isSomebody(e.DestChannel)) this.#answered(this.#callOf(e));
        break;
      case 'Hangup':
        missed = this.#hungUp(e, touched);
        break;
      default:
        return missed;
    }
    this.#tell(touched);
    return missed;
  }

  /**
   * What the switch has up at the moment the portal connects: the rows of
   * CoreShowChannels. Who is on a call is right from here on; what happened to
   * these calls before is not known, and `heard` says so.
   */
  prime(rows) {
    const touched = new Set();
    this.#primedAt = this.#now();
    this.#lost.clear();
    // Not one that hung up while the list was on its way.
    const up = (rows ?? []).filter((row) => row.Uniqueid && !this.#channels.has(row.Uniqueid) && !this.#gone.has(row.Uniqueid));
    const found = up.map((row) => this.#appear(row, { whole: false }, touched));
    up.forEach((row, i) => {
      // Rung by a call, that is, and not by the portal for a click to call.
      if (row.ChannelStateDesc !== 'Ringing' || row.Uniqueid === row.Linkedid) return;
      this.#ring(found[i], { number: row.ConnectedLineNum, name: row.ConnectedLineName, root: row.Linkedid }, touched);
    });
    this.#tell(touched);
  }

  /** The switch is gone, and everything known with it. */
  forget() {
    const touched = new Set(this.#people.keys());
    for (const p of this.#people.values()) {
      p.up.clear();
      p.rings.clear();
    }
    for (const [id, call] of this.#calls) if (call.channels.size) this.#lost.set(id, this.#now());
    this.#calls.clear();
    this.#channels.clear();
    this.#tell(touched);
  }

  // ------------------------------------------------------------- inside ---

  #phone(channelName) {
    const name = endpointOf(channelName);
    if (!name) return null;
    try {
      return this.#findPhone(name);
    } catch (err) {
      // A database that is busy for a moment: this one phone is not known.
      console.warn(`[calls] could not look up ${name}: ${err.message}`);
      return null;
    }
  }

  /**
   * Somebody at a phone, here or outside. Not a robot, and not the switch
   * talking to itself: a Local channel is answered when what it dialled is, and
   * that is said separately.
   */
  #isSomebody(channelName) {
    const name = endpointOf(channelName);
    return Boolean(name) && name !== AI_ENDPOINT;
  }

  /** The call with this Linkedid; a new one if there is none yet. */
  #call(linkedid) {
    let call = this.#calls.get(linkedid);
    if (!call) {
      call = { id: linkedid, ids: [linkedid], channels: new Set(), rings: new Map(), answeredTurn: 0, quiet: false, at: this.#now() };
      this.#calls.set(linkedid, call);
    }
    return call;
  }

  /** Two calls became one: a transfer, a pickup, a room. The switch keeps the older number, and so is that kept here. */
  #join(call, other) {
    for (const channel of other.channels) {
      channel.call = call;
      call.channels.add(channel);
    }
    for (const [lineId, ring] of other.rings) {
      // Two rings of one line, one from each call: the one in progress is the one to go on with.
      const had = call.rings.get(lineId);
      if (had && (had.phones.size || !ring.phones.size)) {
        this.#people.get(ring.personId)?.rings.delete(ring);
        continue;
      }
      if (had) this.#people.get(had.personId)?.rings.delete(had);
      ring.call = call;
      call.rings.set(lineId, ring);
    }
    call.answeredTurn = Math.max(call.answeredTurn, other.answeredTurn);
    call.quiet ||= other.quiet;
    call.ids.push(...other.ids);
    for (const id of other.ids) this.#calls.set(id, call);
  }

  #callOf(e) {
    const channel = this.#channels.get(e.Uniqueid);
    if (channel) this.#moved(channel, e.Linkedid);
    return channel?.call ?? (e.Linkedid ? this.#calls.get(e.Linkedid) : undefined);
  }

  #moved(channel, linkedid) {
    if (!linkedid || linkedid === channel.linkedid) return;
    channel.linkedid = linkedid;
    const call = this.#call(linkedid);
    if (call !== channel.call) this.#join(call, channel.call);
  }

  #appear(e, { whole }, touched) {
    const phone = this.#phone(e.Channel);
    const linkedid = e.Linkedid || e.Uniqueid;
    const channel = {
      id: e.Uniqueid, name: e.Channel, linkedid, whole, phone, call: this.#call(linkedid),
      // The person this phone is a sign of. A test phone is a sign of nobody.
      personId: phone && phone.kind !== 'test_phone' ? phone.person_id : null,
      up: false, ring: null, turn: ++this.#turn,
      // The number this channel began by dialling: of a caller from outside, the account's own.
      dialled: whole ? said(e.Exten) : '',
    };
    channel.call.channels.add(channel);
    this.#channels.set(channel.id, channel);
    // Dialled from here: whatever else this call becomes, it is that call.
    if (channel.id === linkedid && isPublic(e.Exten)) channel.call.quiet = true;
    if (e.ChannelStateDesc === 'Up') this.#up(channel, touched);
    return channel;
  }

  #state(e, touched) {
    const channel = this.#channels.get(e.Uniqueid);
    if (!channel) return;
    this.#moved(channel, e.Linkedid);
    if (e.ChannelStateDesc === 'Up') this.#up(channel, touched);
  }

  #up(channel, touched) {
    // Picked up is taken, whatever happens to the caller in the moment before the
    // two are connected. And picked up on one phone it is no longer a call for the
    // others of the line, though the switch takes a moment to tell them.
    if (channel.ring) {
      // Picked up from a ring that was not to be told of: neither is the call.
      channel.quiet ||= Boolean(channel.ring.quiet);
      this.#lineSays('answered', channel.ring);
      this.#answered(channel.call);
    }
    for (const phone of [...(channel.ring?.phones ?? [])]) this.#ringOver(phone, touched);
    if (channel.up) return;
    channel.up = true;
    if (!channel.personId) return;
    this.#person(channel).up.add(channel);
    touched.add(channel.personId);
  }

  #person(channel) {
    let p = this.#people.get(channel.personId);
    if (!p) this.#people.set(channel.personId, (p = { tenantId: channel.phone.tenant_id, up: new Set(), rings: new Set(), told: '' }));
    return p;
  }

  #rung(e, touched) {
    // Nobody is calling: the portal is ringing this phone for its own person.
    if (!e.Channel) return;
    if (!this.#channels.has(e.DestUniqueid) && !this.#gone.has(e.DestUniqueid) && e.DestUniqueid) {
      this.#appear({ Channel: e.DestChannel, Uniqueid: e.DestUniqueid, Linkedid: e.DestLinkedid }, { whole: false }, touched);
    }
    const channel = this.#channels.get(e.DestUniqueid);
    if (!channel?.phone?.line_id) return;
    this.#callOf(e);
    this.#moved(channel, e.DestLinkedid);
    this.#ring(channel, {
      number: e.CallerIDNum,
      name: e.CallerIDName,
      // An app beside a desk phone is dialled by a leg of the switch's own,
      // which ends long before the call does.
      root: isLocal(e.Channel) ? e.Linkedid : e.Uniqueid,
      context: e.Context,
      dialled: e.Exten,
      turn: Math.min(channel.turn, (isLocal(e.Channel) && this.#channels.get(e.Uniqueid)?.turn) || Infinity),
    }, touched);
  }

  #ring(channel, { number, name, root, context = '', dialled = '', turn = channel.turn }, touched) {
    const { call, phone } = channel;
    if (!phone?.line_id) return;
    let ring = call.rings.get(phone.line_id);
    if (!ring) {
      const from = this.#channels.get(root);
      const theirs = from && !this.#phone(from.name) && this.#isSomebody(from.name);
      ring = {
        call, root, personId: phone.person_id, tenantId: phone.tenant_id, lineId: phone.line_id, line: String(phone.line),
        fromNumber: said(number),
        // Asterisk writes the number into the name where the carrier sent none.
        fromName: /^[\d+\s()-]*$/.test(said(name)) ? '' : said(name),
        direction: theirs ? 'inbound' : 'internal',
        via: this.#shared(phone.tenant_id, dialled),
        quiet: call.quiet || isPublic(number) || /^e911-(?:alert|say)-/.test(context),
        whole: Boolean(from?.whole),
        to: from?.dialled ?? '',
        said: '',
        turn: 0,
        phones: new Set(),
      };
      call.rings.set(phone.line_id, ring);
    }
    // Counted from when its leg was made and not from this event: an app beside
    // a desk phone can be rung an instant after the desk phone was answered,
    // by a leg that was on its way before it.
    ring.turn = Math.max(ring.turn, turn);
    if (channel.up || ring.phones.has(channel) || turn < call.answeredTurn) return;
    // Rung a second time in one call, a queue going round: from now, again.
    if (!ring.phones.size) ring.at = new Date(this.#now()).toISOString();
    ring.phones.add(channel);
    channel.ring = ring;
    // The portal's own test phone is not somebody being called.
    if (phone.kind !== 'test_phone') this.#lineSays('ringing', ring);
    this.#showRing(ring, touched);
  }

  /** Tells whoever listens for lines, once for each thing a line does. */
  #lineSays(what, ring) {
    if (!ring || ring.said === what || !ring.whole || ring.quiet || ring.call.quiet) return;
    // Taken on the test phone, which nobody was told is ringing.
    if (what === 'answered' && ring.said !== 'ringing') return;
    ring.said = what;
    const { tenantId, lineId, line, personId, fromNumber, fromName, to, direction } = ring;
    const told = { what, call: ring.call.id, tenantId, lineId, line, personId, fromNumber, fromName, to, direction, at: new Date(this.#now()).toISOString() };
    for (const fn of this.#lineListeners) {
      try {
        fn(told);
      } catch (err) {
        console.error(`[calls] somebody listening for ringing lines failed: ${err.message}`);
      }
    }
  }

  #shared(tenantId, number) {
    if (!/^\d+$/.test(String(number ?? ''))) return null;
    try {
      return this.#findShared(tenantId, String(number));
    } catch {
      return null; // a name to show, and no more than that
    }
  }

  /** Whether the person sees this ring: a phone of theirs is being rung, by something they may be told of. */
  #showRing(ring, touched) {
    if (!ring.personId || ring.quiet) return;
    const shown = [...ring.phones].some((c) => c.personId === ring.personId);
    const p = this.#people.get(ring.personId);
    if (shown) this.#person({ personId: ring.personId, phone: { tenant_id: ring.tenantId } }).rings.add(ring);
    else if (!p?.rings.delete(ring)) return;
    touched.add(ring.personId);
  }

  /** This phone has stopped ringing, however it did. Said more than once by a queue. */
  #ringOver(channel, touched) {
    const ring = channel?.ring;
    if (!ring) return;
    channel.ring = null;
    ring.phones.delete(channel);
    this.#showRing(ring, touched);
  }

  #answered(call) {
    if (call) call.answeredTurn = ++this.#turn;
  }

  #hungUp(e, touched) {
    const channel = this.#channels.get(e.Uniqueid);
    if (!channel) return [];
    this.#moved(channel, e.Linkedid);
    this.#ringOver(channel, touched);
    const { call } = channel;
    this.#channels.delete(channel.id);
    this.#gone.set(channel.id, { linkedid: channel.linkedid, whole: channel.whole, at: this.#now() });
    call.channels.delete(channel);
    if (channel.personId && this.#people.get(channel.personId)?.up.delete(channel)) touched.add(channel.personId);
    const missed = this.#missedOnce(call, channel.id);
    if (!call.channels.size) for (const id of call.ids) this.#calls.delete(id);
    return missed;
  }

  /**
   * The caller has gone. A line missed the call if nobody took it after that
   * line was rung: a colleague who answered while it was ringing took it, and
   * one who answered first and then passed the caller on did not.
   *
   * Said when the caller goes and not when the ringing stops, because until
   * then somebody may still answer: the next group, the queue, a mobile.
   */
  #missedOnce(call, root) {
    const missed = [];
    for (const [lineId, ring] of call.rings) {
      if (ring.root !== root) continue;
      call.rings.delete(lineId);
      if (ring.direction !== 'inbound' || !ring.whole || call.answeredTurn > ring.turn) continue;
      missed.push({ tenantId: ring.tenantId, lineId, line: ring.line, fromNumber: ring.fromNumber, fromName: ring.fromName, at: ring.at ?? new Date(this.#now()).toISOString() });
    }
    return missed;
  }

  #tell(touched) {
    for (const personId of touched) {
      const p = this.#people.get(personId);
      if (!p) continue;
      const state = this.stateOf(personId);
      const now = JSON.stringify([state.onCall, state.ringing.map((r) => [r.call, r.lineId, r.at])]);
      if (!p.up.size && !p.rings.size) this.#people.delete(personId);
      if (now === (p.told || '[false,[]]')) continue;
      p.told = now;
      for (const fn of this.#listeners) {
        try {
          fn(personId, state);
        } catch (err) {
          console.error(`[calls] somebody listening for who is on the phone failed: ${err.message}`);
        }
      }
    }
  }

  /** What should have ended and did not say so: nobody is shown on a call for ever. */
  #sweep() {
    const now = this.#now();
    if (now - this.#swept < SWEEP_MS) return;
    this.#swept = now;
    for (const [id, was] of this.#gone) if (now - was.at > REMEMBER_MS) this.#gone.delete(id);
    for (const [id, at] of this.#lost) if (now - at > FORGET_AFTER_MS) this.#lost.delete(id);
    const touched = new Set();
    for (const call of new Set(this.#calls.values())) {
      if (now - call.at < FORGET_AFTER_MS) continue;
      for (const channel of call.channels) {
        this.#ringOver(channel, touched);
        this.#channels.delete(channel.id);
        if (channel.personId && this.#people.get(channel.personId)?.up.delete(channel)) touched.add(channel.personId);
      }
      for (const id of call.ids) this.#calls.delete(id);
    }
    this.#tell(touched);
  }
}

/** The one this process keeps. Its driver feeds it; anybody may listen. */
export const callWatch = new CallWatch();
