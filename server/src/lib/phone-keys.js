import { db } from '../db/index.js';
import { KEY_KINDS, isKeyKind, kindSpec, keyKindCatalogue, resolveKey, targetsFor, TARGETS,
  nightProfile } from './key-kinds.js';
import {
  GRANDSTREAM_KEY_MODELS, MAX_LABEL, MAX_VALUE, PICKUP_PREFIX_P, grandstreamKeyCount, grandstreamModel, grandstreamSlots,
} from '../data/grandstream-keys.js';

export { KEY_KINDS, isKeyKind, kindSpec, keyKindCatalogue, targetsFor, TARGETS, nightProfile };

/**
 * The programmable keys beside a handset's screen.
 *
 * On every phone system anybody has used, this is where the work happens: a
 * lamp per colleague, lit when they are on a call and flashing when their
 * phone rings; a key that puts a call in a slot so it can be shouted about; a
 * button the warehouse presses to page the yard. What each key *means* lives
 * in key-kinds.js. This file is the other three questions:
 *
 *   which twenty buttons a phone has, and what is on each of them;
 *   whether a key will actually work, or is decoration;
 *   and how to say all of it in each vendor's own syntax.
 *
 * Three things have to line up or a key does nothing, and every one of them
 * fails silently:
 *
 *   the switch has to publish the state -- a hint, in the account's own
 *   context. Without it a phone subscribing is answered "no such extension"
 *   and nothing anywhere reports the refusal.
 *
 *   the phone has to be told to watch it, in that vendor's syntax, with the
 *   right key type: BLF and not speed dial, or the key dials and never lights.
 *
 *   and the thing has to still exist. A key pointing at a deleted ring group
 *   subscribes to nothing and sits dark, which from the desk is
 *   indistinguishable from the first case.
 */

/** How many programmable keys the editor offers. A phone has more; nobody uses more. */
export const BUTTON_COUNT = Number(process.env.PHONE_BUTTON_COUNT || 20);

/**
 * Button 1 is the phone's own registered line.
 *
 * Not a convention -- a fact about the handsets. Writing a park slot or a BLF
 * over key 1 takes the line away, and the phone then cannot place a call at
 * all. PARK_KEY_START exists for fleets that have something else on key 2.
 */
export const RESERVED_POSITIONS = 1;

/** The account this device belongs to, and the line it rings as. */
function deviceContext(deviceId) {
  const device = db
    .prepare(
      `SELECT d.*, e.number AS own_extension
         FROM devices d LEFT JOIN extensions e ON e.id = d.extension_id
        WHERE d.id = ?`,
    )
    .get(Number(deviceId));
  return device ?? null;
}

/**
 * The keys somebody has set on a device, each resolved into what it does.
 *
 * `missing` is the half that matters. A key pointing at something no longer on
 * the account still saves and still renders, and on the desk it is a button
 * that does nothing -- which reads as a broken phone, and sends somebody to
 * look in the wrong place entirely.
 */
export function keysFor(deviceId) {
  const device = deviceContext(deviceId);
  if (!device) return [];

  return db
    .prepare('SELECT * FROM phone_keys WHERE device_id = ? ORDER BY position')
    .all(Number(deviceId))
    .map((key) =>
      resolveKey(key, { tenantId: device.tenant_id, ownExtension: device.own_extension }),
    );
}

/**
 * All twenty buttons, whether or not anything is on them.
 *
 * The editor wants the empty ones as much as the full ones -- a list of three
 * assigned keys tells nobody which button on the desk is which.
 */
export function buttonsFor(deviceId, { count = BUTTON_COUNT } = {}) {
  const device = deviceContext(deviceId);
  if (!device) return [];

  const assigned = new Map(keysFor(deviceId).map((k) => [k.position, k]));

  return Array.from({ length: count }, (_, i) => {
    const position = i + 1;
    const key = assigned.get(position);
    if (key) return { ...key, position, source: 'set' };
    if (position <= RESERVED_POSITIONS) {
      return {
        position,
        kind: '',
        label: 'This phone’s own line',
        source: 'line',
        note: 'Reserved. A key written over it takes the phone’s line away.',
      };
    }
    // Empty means empty.
    //
    // This used to hand back the account's park orbit for every position
    // nobody had chosen, so a phone with three keys set arrived with eight
    // more it was never given -- labelled Park 71 to Park 78 -- and the editor
    // showed rows reading "Empty" with "Park orbit - Park 71" beside them,
    // which is two different answers to the same question on one line.
    //
    // Park keys are still available: `park_slot` is a kind like any other, and
    // a template that wants the whole orbit written regardless of what anybody
    // set still has {{park_keys_yealink}} and {{park_keys_polycom}}. The
    // difference is that a button now carries what somebody put on it, and a
    // button nobody touched carries nothing.
    return { position, kind: '', label: '', source: 'free' };
  });
}

/**
 * Every key the phone should end up with.
 *
 * Keys that cannot work are left out rather than written. A key that
 * subscribes to nothing sits dark and looks exactly like a switch publishing
 * nothing, so shipping it would hide the fault it is reporting.
 */
export function fullKeyPlan(deviceId, options = {}) {
  return buttonsFor(deviceId, options)
    .filter((b) => b.source === 'set' && b.kind && !b.missing)
    .sort((a, b) => a.position - b.position);
}

// ------------------------------------------------------------- the vendors ---

/**
 * A label, made safe for the file it is going into.
 *
 * These blocks are substituted into a template *raw* -- they are several lines
 * of configuration, and escaping them as a value would flatten a Yealink block
 * onto one line and turn a Polycom attendant list into &quot;. That was safe
 * while the only thing in them was a slot number. It stopped being safe the
 * moment a key carried a label somebody typed.
 *
 * Newlines go unconditionally and first: they are the only character that can
 * turn a value into an extra setting, and no format escapes them into
 * harmlessness.
 */
const flatten = (text) => String(text ?? '').replace(/[\r\n]+/g, ' ').trim();
const forText = (text) => flatten(text);
const forXml = (text) =>
  flatten(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

/** A dialable value. Never anything but the characters a phone can send. */
const forDialing = (value) => String(value ?? '').replace(/[^0-9*#+]/g, '');

/**
 * Yealink line keys.
 *
 * Only three type numbers are used, and that is deliberate rather than lazy.
 * 13 (speed dial), 16 (BLF) and 12 (voice mail) are the ones this project has
 * verified against real handsets; the rest of Yealink's table is thirty-odd
 * numbers whose meanings differ between the T4 and T5 families, and a key
 * written with the wrong one does not fail -- it does something else, quietly,
 * on somebody's desk.
 *
 * So every kind maps onto one of those three:
 *
 *   anything with a lamp is 16, with `.value` as the thing watched. That
 *   includes park slots (10, Call Park, parks a call and shows nothing, so a
 *   wall of type 10 keys cannot tell you a call is waiting) and the sign-in
 *   keys, whose lamp is a Custom device state the dialplan sets.
 *
 *   anything without one is 13, which dials `.value` and never lights.
 *
 *   a mailbox watch is 12, which is the only type that subscribes for
 *   message-waiting on a mailbox the phone does not own.
 *
 * `.extension` is Yealink's field for the digits sent when the key is pressed
 * *while it is flashing* -- the pickup code. Left blank on a busy key, pressing
 * a ringing colleague's key calls them back and the caller hears two phones.
 */
export function keysYealink(plan) {
  return plan
    .map((key) => {
      const at = key.position;
      const type = key.mailbox ? 12 : key.watch ? 16 : 13;
      // A watched key subscribes to what it watches; an unwatched one dials.
      // They are usually the same string and are not always: a sign-in key
      // watches a device state and dials a feature code.
      const value = forDialing(key.mailbox || key.watch || key.dial);
      const lines = [
        `linekey.${at}.type = ${type}`,
        `linekey.${at}.line = 1`,
        `linekey.${at}.value = ${value}`,
        `linekey.${at}.label = ${forText(key.label)}`,
      ];
      if (key.pickup) lines.push(`linekey.${at}.extension = ${forDialing(key.pickup)}`);
      return lines.join('\n');
    })
    .join('\n');
}

/**
 * Fanvil DSS keys, in the <sysConf> dialect.
 *
 * A key is a <Fkey> with a Type, a Value and a Title. Type 2 is the phone's
 * own line (Value SIP1), Type 1 a memory key whose Value is
 * `number@line/subtype`, and the subtype letter is the whole behaviour:
 *
 *   f    speed dial. Dials the number; no lamp, no subscription.
 *   bb   BLF, blind transfer. Subscribes to the number for the lamp; pressed
 *        while idle it dials the number, pressed during a call it transfers
 *        the call there. That is what a watched colleague, a park slot and
 *        the park key all want: the lamp, a call to it, and a transfer to it
 *        mid-call, which is how a call is parked.
 *
 * The letters are Fanvil's, as the maintained open-source template sets
 * carry them (speed dial `f` with no BLF; BLF `bc` new call, `bb` blind
 * transfer, `ba` attended, `bf` conference; `m` message waiting; `c` call
 * park; `i` intercom). Two are used, for the same reason the Yealink block
 * uses three type numbers: a key written with a subtype whose behaviour has
 * not been checked does not fail, it does something else on somebody's desk.
 *
 * A mailbox watch is written as a speed dial into that mailbox rather than
 * as `m`: Fanvil's message-waiting key subscribes for the phone's own
 * mailbox, and a key that quietly watched the wrong one would be worse than
 * one with no lamp. The editor says the lamp is Yealink-only.
 *
 * The pickup of a ringing colleague's call is not on the key. Fanvil dials
 * the line's pickup prefix in front of a BLF number when the lamp is
 * flashing, so the prefix is written once on the line -- see the template.
 *
 * Where the keys sit differs by family and the three spellings are all
 * written, because a phone ignores the ones it has not got and the file is
 * the same: the U series and the X7 have side keys (<dssSide>), the X1S,
 * X303 and V series have their DSS keys under <internal>, and the X3U alone
 * spells its side keys <SidekeyConfig1>. Key 1 is the line on every one of
 * them, and is written so, because a key wall that starts at 2 leaves
 * nothing on 1 and a phone with nothing on 1 has no line key.
 */
export function keysFanvil(plan, { line = 1 } = {}) {
  if (!plan.length) return '';
  const fkey = (index, type, value, title, indent) =>
    [
      `${indent}<Fkey index="${index}">`,
      `${indent}  <Type>${type}</Type>`,
      `${indent}  <Value>${value}</Value>`,
      `${indent}  <Title>${title}</Title>`,
      `${indent}</Fkey>`,
    ].join('\n');
  const entries = (indent) => [
    fkey(1, 2, `SIP${line}`, '', indent),
    ...plan.map((key) => {
      const value = forDialing(key.mailbox ? key.dial : key.watch || key.dial);
      const subtype = key.watch || key.park ? 'bb' : 'f';
      return fkey(key.position, 1, `${value}@${line}/${subtype}`, forXml(key.label), indent);
    }),
  ];
  return [
    '    <dssSide index="1">',
    ...entries('      '),
    '    </dssSide>',
    '    <internal index="1">',
    ...entries('      '),
    '    </internal>',
    ...entries('    ').map((e) =>
      e.replace(/<Fkey index="(\d+)">/, '<SidekeyConfig1 index="$1">').replace('</Fkey>', '</SidekeyConfig1>'),
    ),
  ].join('\n');
}

/** The positions saved on a device from the Keys screen, as numbers. */
export const savedPositions = (device) =>
  String(device?.keys_saved ?? '').split(',').map(Number).filter((n) => n > RESERVED_POSITIONS);

/** What a Grandstream key is set to, by what pressing it should do. */
function grandstreamMode(key) {
  if (key.watch) return 'blf';
  if (key.park) return 'call_park';
  return key.dtmf ? 'dial_dtmf' : 'speed_dial';
}

/**
 * Grandstream keys, as P-values.
 *
 * The same key is a different number on every model, and a wrong number is
 * stored against some other setting, so this writes nothing at all until it is
 * told which model it is writing for. The numbers and where they were read are
 * in data/grandstream-keys.js.
 *
 * `positions` are the ones saved from the Keys screen (devices.keys_saved),
 * and only those are written. Grandstreams were provisioned for a long time
 * without their keys: whatever somebody chose in the portal then was never
 * sent, and what is on the desk was set on the phone by hand. Sending it all
 * because the portal was updated would write over those. A position saved and
 * later emptied is still written, as None, or the phone would keep the key.
 *
 *   anything watched  Busy Lamp Field. Pressed while flashing, the phone dials
 *                     the pickup prefix in front of the number, so the prefix
 *                     is written once, on the account. A parking slot too, and
 *                     not Monitored Call Park, which is the obvious choice and
 *                     loses calls: pressed during one it transfers it to the
 *                     slot, and on this switch a slot's number only collects.
 *                     Tried on Asterisk 22: the transfer is accepted, the
 *                     caller is told there is no call there, and is cut off
 *   park a call       Call Park, which transfers to the park extension
 *   tones mid-call    Dial DTMF
 *   anything else     Speed Dial, a watched mailbox included: no lamp
 *
 * The keys past the ones a phone always has are added to it one after
 * another, and Grandstream's template says that leaving one out removes every
 * one after it. So a gap is written, as None.
 */
export function keysGrandstream(plan, { model = null, positions = [], pickup = '' } = {}) {
  const slots = grandstreamSlots(model);
  const saved = new Set(positions);
  if (!slots.length || !saved.size) return '';
  const chosen = new Map(plan.filter((k) => saved.has(k.position)).map((k) => [k.position, k]));

  const last = Math.max(0, ...slots.filter((s) => s.added && saved.has(s.position)).map((s) => s.vpk));
  const wanted = slots
    .filter((s) => saved.has(s.position) || (s.added && s.vpk <= last))
    // In the order the phone adds them, whatever page they are on.
    .sort((a, b) => Number(a.vpk === null) - Number(b.vpk === null) || (a.vpk ?? a.position) - (b.vpk ?? b.position));

  const p = (number, value) => `<P${number}>${value}</P${number}>`;
  const lines = wanted.map((slot) => {
    const key = chosen.get(slot.position);
    const mode = key ? grandstreamMode(key) : 'none';
    const value = key ? forDialing(mode === 'blf' ? key.watch : key.dial) : '';
    return `    ${p(slot.p.mode, slot.modes[mode])}${p(slot.p.account, 0)}`
      + `${p(slot.p.label, key ? forXml([...flatten(key.label)].slice(0, MAX_LABEL).join('')) : '')}`
      + `${p(slot.p.value, value.slice(0, MAX_VALUE))}`;
  });
  if (!lines.length) return '';
  if (pickup && [...chosen.values()].some((k) => grandstreamMode(k) === 'blf')) {
    lines.push(`    ${p(PICKUP_PREFIX_P, forDialing(pickup))}`);
  }
  return `\n    <!-- The keys set under Devices, for a ${model}. Four numbers a key: what it
         does, which account (0 is the first), its label and its number. None is
         -1. They are read from the configuration template Grandstream publishes
         for this model, and are not the same on another. -->\n` + lines.join('\n');
}

/**
 * What the Keys screen has to say about a Grandstream, or null for any other
 * phone. The model decides everything here, so not knowing it is the first
 * thing worth saying.
 *
 *   { model, count, waiting: [positions], places: { 5: 'MPK 1' } }
 *
 * `waiting` are keys chosen before this portal wrote them: they are in the
 * list and not on the phone until somebody presses Save.
 */
export function grandstreamKeyFacts(device, template) {
  if (!String(template?.template ?? '').includes('{{keys_grandstream}}')) return null;
  const model = modelOfGrandstream(device, template);
  const saved = new Set(savedPositions(device));
  const chosen = db.prepare('SELECT position FROM phone_keys WHERE device_id = ? ORDER BY position').all(device.id);
  return {
    model,
    count: grandstreamKeyCount(model),
    models: Object.keys(GRANDSTREAM_KEY_MODELS),
    waiting: chosen.map((k) => k.position).filter((at) => !saved.has(at)),
    places: Object.fromEntries(grandstreamSlots(model).map((s) => [s.position, s.key])),
  };
}

/** What the phone called itself, then what somebody typed, then a template named after one model. */
export const modelOfGrandstream = (device, template = null) =>
  grandstreamModel(device?.provisioned_agent, device?.model, template?.model);

/** Which exact models a device form should offer: a template for one names it, and one with no keys has no use for it. */
export const grandstreamModelsFor = (template) =>
  (String(template?.template ?? '').includes('{{keys_grandstream}}') && !grandstreamModel(template.model)
    ? Object.keys(GRANDSTREAM_KEY_MODELS)
    : []);

/**
 * Polycom's attendant list.
 *
 * A VVX has no per-key type the way a Yealink does; the buddy list is what
 * lights the keys, in the order it is written. So position is the order here,
 * and anything with no lamp is left out -- a resource the phone watches and
 * that publishes nothing sits dark and reads as broken.
 *
 * `type="automata"` marks a park orbit. It is the setting nobody sets and the
 * one that matters: it tells the phone the thing it watches is a slot, so
 * pressing the key during a call parks that call rather than putting it on
 * hold and dialling the slot number.
 *
 * `slotType` is what to call a slot instead, for the Edge E template. Poly's
 * guide to that phone says an automata key pressed during a call blind
 * transfers it, and a slot on this switch only collects: the caller would be
 * cut off. A normal one is put on hold and the slot dialled, which loses
 * nobody.
 *
 * A mailbox watch is dropped entirely rather than approximated. A VVX does not
 * subscribe for message-waiting on somebody else's mailbox, and a key that
 * silently watched the wrong thing would be worse than a key that is not there
 * -- the editor says so beside the kind.
 */
export function keysPolycom(plan, { server = '', slotType = 'automata' } = {}) {
  return plan
    .filter((key) => key.watch && !key.mailbox)
    .map((key, i) => {
      const n = i + 1;
      const dialed = forDialing(key.watch);
      const address = server ? `sip:${dialed}@${forXml(server)}` : dialed;
      return [
        `    attendant.resourceList.${n}.address="${address}"`,
        `    attendant.resourceList.${n}.label="${forXml(key.label)}"`,
        `    attendant.resourceList.${n}.type="${key.park ? slotType : 'normal'}"`,
      ].join('\n');
    })
    .join('\n');
}
