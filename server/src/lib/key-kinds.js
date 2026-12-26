import { db } from '../db/index.js';
import { orbitForPhones, orbitSlots } from './parking.js';
import { FEATURE_CODES, featureCode } from './feature-codes.js';
import { describeDestination } from './destinations.js';

/**
 * What a programmable key on a desk phone can be.
 *
 * A phone has twenty of these and, on every system anybody has used, they are
 * where the work actually happens: the receptionist's wall of lamps, the
 * warehouse page button, the key somebody presses to put a call in a slot and
 * shout down the corridor. Getting the vocabulary right matters more than the
 * rendering, because the rendering is three vendors and the vocabulary is what
 * everybody has to agree on -- the editor, the dialplan, and whoever answers
 * the phone when a key does not do what its label says.
 *
 * ---------------------------------------------------------------------------
 * The shape
 *
 * Every kind resolves to at most four facts, and nothing else:
 *
 *   dial    what the phone sends when the key is pressed. A number, an
 *           extension, or a feature code.
 *   watch   what it subscribes to for a lamp, or null for a key that never
 *           lights. A key that watches something the switch publishes no hint
 *           for is decoration, so this is checked rather than hoped for.
 *   pickup  what to send when the key is pressed *while it is flashing* --
 *           i.e. answering the call ringing at somebody else's desk instead
 *           of calling them back, which is what makes a BLF wall usable.
 *   note    what to tell the person setting it up, where the key needs
 *           something outside this screen to work.
 *
 * The vendor renderers take that and nothing else. They hold no knowledge of
 * ring groups or park orbits, and this module holds none of Yealink's key type
 * numbers, which is the only way either half stays correct when the other
 * changes.
 *
 * ---------------------------------------------------------------------------
 * Two names worth pinning, because this platform does not use them
 *
 * "Hunt group" here is a **ring group** -- a fixed list of people, rung
 * together or one after another. "Advanced hunt group" is a **queue** -- with
 * agents, a strategy, hold music and a wait. That is the mapping this
 * implements; if it is the wrong way round for your customers it is a label
 * change in this file and the picker follows.
 */

/**
 * The things a key can point at, and where each lives.
 *
 * One table rather than a switch in five places: the editor asks the API what
 * it may choose, the validator asks the same question, and the renderer
 * resolves through the same rows. A target that exists in one and not the
 * others is how a key saves cleanly and points at nothing.
 */
export const TARGETS = {
  user: {
    label: 'A person',
    // Only people with a line, because a key pointing at somebody with no
    // extension has nothing to dial and nothing to watch.
    list: (tenantId) =>
      db
        .prepare(
          `SELECT e.id, e.number, coalesce(u.name, e.display_name) AS name,
                  (SELECT count(*) FROM devices d WHERE (d.extension_id = e.id OR d.hotdesk_extension_id = e.id) AND d.status='active' AND d.kind != 'test_phone') AS handsets
             FROM extensions e
             LEFT JOIN users u ON u.id = e.user_id
            WHERE e.tenant_id = ? AND e.status = 'active'
            ORDER BY e.number`,
        )
        .all(tenantId),
    dial: (row) => row.number,
  },
  voicemail: {
    label: "A person's voicemail",
    list: (tenantId) => TARGETS.user.list(tenantId),
    // The mailbox, not the desk: dialling the extension rings the phone,
    // which is the opposite of what somebody pressing "leave a message"
    // wants. *98 is the any-mailbox entry the dialplan already renders.
    dial: (row) => `${FEATURE_CODES.voicemail_any}${row.number}`,
  },
  ring_group: {
    label: 'A hunt group',
    list: (tenantId) =>
      db.prepare('SELECT id, number, name FROM ring_groups WHERE tenant_id = ? ORDER BY number').all(tenantId),
    dial: (row) => row.number,
  },
  queue: {
    label: 'An advanced hunt group',
    list: (tenantId) =>
      db.prepare('SELECT id, number, name FROM queues WHERE tenant_id = ? ORDER BY number').all(tenantId),
    dial: (row) => row.number,
  },
  ivr: {
    label: 'A menu',
    list: (tenantId) =>
      db.prepare('SELECT id, number, name FROM ivrs WHERE tenant_id = ? ORDER BY number').all(tenantId),
    dial: (row) => row.number,
  },
  page_group: {
    label: 'A page group',
    list: (tenantId) =>
      db.prepare('SELECT id, number, name FROM paging_groups WHERE tenant_id = ? ORDER BY number').all(tenantId),
    dial: (row) => row.number,
  },
  pickup_group: {
    label: 'A pickup group',
    list: (tenantId) =>
      db.prepare('SELECT id, number, name FROM pickup_groups WHERE tenant_id = ? ORDER BY name').all(tenantId),
    dial: (row) => `${FEATURE_CODES.pickup_group}${row.number}`,
  },
  did: {
    label: 'One of your phone numbers',
    list: (tenantId) =>
      db
        .prepare("SELECT id, e164 AS number, coalesce(label, e164) AS name FROM dids WHERE tenant_id = ? ORDER BY e164")
        .all(tenantId),
    dial: (row) => row.number,
  },
  park_slot: {
    label: 'A parking slot',
    // Not a table: the slots are a range on the account's orbit, so they are
    // derived rather than stored, and a key pointing at slot 79 of an
    // eight-slot orbit has to be catchable.
    list: (tenantId) => {
      const orbit = orbitForPhones(tenantId);
      if (!orbit) return [];
      return orbitSlots(orbit).map((slot) => ({ id: Number(slot), number: slot, name: `Slot ${slot}` }));
    },
    dial: (row) => row.number,
  },
};

export const targetKinds = () =>
  Object.entries(TARGETS).map(([value, t]) => ({ value, label: t.label }));

/** Everything of one kind this account has, for the editor's second dropdown. */
export function targetsFor(tenantId, targetType) {
  const spec = TARGETS[targetType];
  return spec ? spec.list(tenantId) : [];
}

const targetRow = (tenantId, targetType, targetId) =>
  targetsFor(tenantId, targetType).find((row) => Number(row.id) === Number(targetId)) ?? null;

/**
 * What an account's night mode actually does, if anything.
 *
 * A night key is the one kind that can be perfectly wired and still change
 * nothing. Pressing it sets the account closed and the lamp lights, so from
 * the desk it works -- but if no after-hours destination has been chosen the
 * closed state is a no-op and every call carries on to wherever it normally
 * goes. Somebody locks up, presses the key, sees the light and leaves.
 *
 * So this is a `note` and not a `missing`: the key is written, the lamp is
 * real, and the thing that is absent is named on the screen where it can be
 * fixed. Reporting it as broken would drop a working key; reporting nothing
 * would be the silent failure this whole file exists to prevent.
 */
export function nightProfile(tenantId) {
  const tenant = db
    .prepare('SELECT after_hours_type AS type, after_hours_id AS id FROM tenants WHERE id = ?')
    .get(Number(tenantId));
  if (!tenant?.type) {
    return {
      profile: null,
      note:
        'This account has no after-hours destination, so switching to closed changes nothing — ' +
        'calls carry on to wherever each number normally goes.',
    };
  }
  return {
    profile: describeDestination(tenantId, { type: tenant.type, id: tenant.id }),
    note: null,
  };
}

/**
 * Every kind of key, in the order somebody would look for them.
 *
 * `targets` is which of the above a kind accepts; an empty list means the kind
 * needs no pointer at all, and `free` means it takes typed digits. `resolve`
 * turns a saved row into the four facts at the top of this file.
 */
export const KEY_KINDS = [
  // ------------------------------------------------------------- calling ---
  {
    kind: 'speed_dial',
    label: 'Speed dial',
    blurb: 'Dials one thing. The key never lights — nothing is being watched.',
    targets: ['user', 'voicemail', 'ring_group', 'queue', 'ivr', 'page_group', 'did'],
    free: true,
    resolve: ({ dial }) => ({ dial }),
  },
  {
    kind: 'blf',
    label: 'Busy lamp — watch a colleague',
    blurb:
      'Lit while they are on a call, flashing while their phone rings. Pressing it while it ' +
      'flashes answers the call at their desk; pressing it otherwise calls them.',
    targets: ['user'],
    resolve: ({ dial }) => ({ dial, watch: dial, pickup: `${FEATURE_CODES.pickup_direct}${dial}` }),
  },
  {
    kind: 'remote_line',
    label: "Remote line — appear as somebody's line",
    blurb:
      'The same lamp as a busy key, and pressing it always calls them — it will not intercept a ' +
      'call ringing at their desk. For watching a colleague you cover for rather than answer for.',
    targets: ['user'],
    resolve: ({ dial }) => ({ dial, watch: dial }),
  },
  {
    kind: 'voicemail_watch',
    label: "Watch somebody else's mailbox",
    blurb:
      'Lights when there is a new message in their mailbox, and dials into it when pressed. ' +
      'Yealink handsets only — no other vendor here subscribes to a mailbox it does not own.',
    targets: ['user'],
    yealinkOnly: true,
    resolve: ({ row, dial }) => ({
      dial: `${FEATURE_CODES.voicemail_any}${row.number}`,
      mailbox: row.number,
    }),
  },

  // -------------------------------------------------------------- groups ---
  {
    kind: 'hunt_toggle',
    label: 'Hunt group — sign in and out',
    blurb:
      'Takes this line out of the group and puts it back. Lit while you are signed in, so the key ' +
      'is also the answer to "am I still in it?".',
    targets: ['ring_group'],
    // The per-person form of the code, because the lamp has to show *this*
    // phone's membership and a hint is a static line in the dialplan -- it
    // cannot say "whoever is calling". `*47600` typed on a keypad toggles the
    // caller; `*47600*1001` is the same thing said out loud, and it is what a
    // key dials and watches. See renderQueueSignIn's twin in asterisk.js.
    resolve: ({ row, tenantId, mine }) => ({
      dial: mine ? `${FEATURE_CODES.hunt_toggle}${row.number}*${mine}` : `${FEATURE_CODES.hunt_toggle}${row.number}`,
      watch: mine ? `${FEATURE_CODES.hunt_toggle}${row.number}*${mine}` : null,
      device: mine ? `Custom:hunt-${tenantId}-${row.number}-${mine}` : null,
      needsLine: true,
    }),
  },
  {
    kind: 'queue_toggle',
    label: 'Advanced hunt group — sign in and out',
    blurb: 'The same for a queue: pauses and unpauses you as an agent, and shows which you are.',
    targets: ['queue'],
    resolve: ({ row, tenantId, mine }) => ({
      dial: mine ? `${FEATURE_CODES.queue_toggle}${row.number}*${mine}` : `${FEATURE_CODES.queue_toggle}${row.number}`,
      watch: mine ? `${FEATURE_CODES.queue_toggle}${row.number}*${mine}` : null,
      device: mine ? `Custom:queue-${tenantId}-${row.number}-${mine}` : null,
      needsLine: true,
    }),
  },

  // -------------------------------------------------------------- pickup ---
  {
    kind: 'pickup_user',
    label: "Pick up one person's call",
    blurb: 'Answers the call ringing at that desk. No lamp — use a busy key if you want to see it.',
    targets: ['user'],
    resolve: ({ dial }) => ({ dial: `${FEATURE_CODES.pickup_direct}${dial}` }),
  },
  {
    kind: 'pickup_group',
    label: 'Pick up a particular group',
    blurb: 'Answers whatever is ringing in that pickup group.',
    targets: ['pickup_group'],
    resolve: ({ dial }) => ({ dial }),
  },
  {
    kind: 'pickup_any_group',
    label: 'Pick up any group you are in',
    blurb: 'Answers the oldest call ringing in any pickup group this phone belongs to.',
    targets: [],
    resolve: () => ({ dial: FEATURE_CODES.pickup_any_group }),
  },
  {
    kind: 'pickup_company',
    label: 'Pick up any call in the company',
    blurb:
      'Answers anything ringing anywhere on the account, pickup group or not. Powerful and blunt: ' +
      'on a busy account it will often be a call that was not for you.',
    targets: [],
    resolve: () => ({ dial: FEATURE_CODES.pickup_company }),
  },

  // ---------------------------------------------------------------- park ---
  {
    kind: 'park',
    label: 'Park a call',
    blurb: 'Puts the call you are on into the next free slot and reads the slot number back.',
    targets: [],
    resolve: ({ tenantId }) => {
      const orbit = orbitForPhones(tenantId);
      return { dial: orbit ? String(orbit.park_ext) : '', park: true };
    },
  },
  {
    kind: 'park_slot',
    label: 'Watch one parking slot',
    blurb: 'Lit while a call is waiting in that slot. Press to collect it.',
    targets: ['park_slot'],
    resolve: ({ dial, tenantId }) => {
      const orbit = orbitForPhones(tenantId);
      return {
        dial,
        watch: dial,
        // Parking slots publish state under the lot's own name rather than as
        // an extension, which is why parkinghints has to be on -- see
        // renderParkingConf.
        device: orbit ? `park:${dial}@${orbit.name ?? ''}` : null,
        park: true,
      };
    },
  },

  // ------------------------------------------------------------- features ---
  {
    kind: 'access_code',
    label: 'Access code — dial anything',
    blurb:
      'Sends whatever you type here. For a feature code this screen does not know about, or a ' +
      'sequence a carrier or a door entry system needs.',
    targets: [],
    free: true,
    resolve: ({ value }) => ({ dial: value }),
  },
  {
    kind: 'call_record',
    label: 'Record this call',
    blurb:
      'Sends the recording code into the call you are on. It is a tone the switch listens for ' +
      'mid-call, not a number, so the key must be one the phone sends as DTMF — see the note ' +
      'beside it once you save.',
    targets: [],
    resolve: ({ tenantId }) => ({ dial: featureCode('record', tenantId), dtmf: true }),
  },
  {
    kind: 'page_answer',
    label: 'Page a group',
    blurb:
      'Opens a page to that group. The code is shown beside the key so it can be dialled from a ' +
      'phone that has no button for it.',
    targets: ['page_group'],
    resolve: ({ dial }) => ({ dial }),
  },
  {
    kind: 'hotdesk_sign_in',
    label: 'Hot desk: sign in',
    blurb:
      'On a hot desk phone: asks for your extension and voicemail PIN, then the phone rings and ' +
      'calls as you. Yealink and Fanvil phones only; on others, dial the code.',
    targets: [],
    resolve: () => ({ dial: FEATURE_CODES.hotdesk_in }),
  },
  {
    kind: 'hotdesk_sign_out',
    label: 'Hot desk: sign out',
    blurb: 'On a hot desk phone: signs whoever is at it out, and it goes back to being the desk’s own phone.',
    targets: [],
    resolve: () => ({ dial: FEATURE_CODES.hotdesk_out }),
  },
  {
    kind: 'night_mode',
    label: 'Night mode',
    blurb:
      'Switches the account between open and closed, and lights while it is closed. Needs an ' +
      'after-hours destination set, or there is nothing for the closed state to do.',
    targets: [],
    resolve: ({ tenantId }) => ({
      dial: FEATURE_CODES.night_mode,
      watch: FEATURE_CODES.night_mode,
      device: `Custom:night-${tenantId}`,
      ...nightProfile(tenantId),
    }),
  },
];

const BY_KIND = new Map(KEY_KINDS.map((k) => [k.kind, k]));
export const isKeyKind = (kind) => BY_KIND.has(String(kind));
export const kindSpec = (kind) => BY_KIND.get(String(kind)) ?? null;

/**
 * What the editor may offer: every kind, what it accepts, and what it says.
 *
 * Served rather than written into the web app, so the list the portal shows
 * and the list the switch understands cannot drift -- a kind offered in a
 * dropdown and unknown here would save and then render as nothing.
 */
export const keyKindCatalogue = () =>
  KEY_KINDS.map(({ kind, label, blurb, targets, free, yealinkOnly }) => ({
    kind,
    label,
    blurb,
    targets: targets.map((t) => ({ value: t, label: TARGETS[t].label })),
    free: Boolean(free),
    yealink_only: Boolean(yealinkOnly),
  }));

/**
 * One saved key, resolved into what the phone should do with it.
 *
 * `missing` is the important half. A key pointing at a ring group somebody
 * deleted, a slot outside the orbit, or a person whose line has gone still
 * saves and still renders -- and on the desk it is a button that does nothing,
 * which reads as a broken phone. Every kind that can point at something says
 * here when that something is gone.
 */
export function resolveKey(key, { tenantId, ownExtension = '' }) {
  const spec = kindSpec(key.kind);
  if (!spec) return { ...key, missing: `${key.kind} is not a kind of key` };

  let row = null;
  let dial = String(key.value ?? '');
  let missing = null;

  // A kind that takes typed digits, with nothing chosen: the digits are the
  // whole answer. A speed dial to a number off the account is the ordinary
  // case of this, and resolving it against the account's people would fail to
  // find the head office and drop the key.
  const typed = spec.free && !key.target_id;

  if (spec.targets.length && !typed) {
    row = key.target_type && key.target_id
      ? targetRow(tenantId, key.target_type, key.target_id)
      : // A key saved before targets existed: match on the number it dials, so
        // an old row keeps working and still gets a name in the editor.
        targetsFor(tenantId, spec.targets[0]).find((r) => String(r.number) === dial) ?? null;

    if (!row) {
      missing =
        key.target_type && key.target_id
          ? `${TARGETS[key.target_type]?.label ?? key.target_type} — the one this key points at is gone`
          : `${dial || 'nothing'} is not on this account any more`;
    } else {
      const type = key.target_type && TARGETS[key.target_type] ? key.target_type : spec.targets[0];
      dial = String(TARGETS[type].dial(row));
    }
  }

  const mine = String(ownExtension ?? '');
  const facts =
    row || typed || !spec.targets.length
      ? spec.resolve({ row, dial, tenantId, value: key.value, mine })
      : {};

  // A sign-in key on a phone with no line of its own has nothing to sign in
  // *as*, and would toggle whoever happened to be calling from it.
  if (!missing && facts.needsLine && !mine) {
    missing = 'this handset has no line, so there is nobody for a sign-in key to sign in';
  }

  // A lamp needs something to watch. The commonest cause of a dark key is a
  // person with no handset: the switch deliberately publishes no hint for a
  // line nothing registers on, because a hint naming nothing reports that
  // person idle for ever, which is worse than a key that is obviously dead.
  if (!missing && facts.watch && row && Object.hasOwn(row, 'handsets') && !row.handsets) {
    missing = `${row.name} has no handset, so there is no state to show`;
  }
  if (!missing && !facts.dial && spec.kind === 'park') {
    missing = 'this account has no park orbit, so there is nowhere to put a call down';
  }

  return {
    ...key,
    kind: spec.kind,
    label: key.label || row?.name || spec.label,
    // What somebody actually typed, as distinct from what `label` resolved to.
    //
    // The editor needs the difference. It binds its box to a label, and bound
    // to the resolved one it showed "Sam Okonkwo" in a field that was empty on
    // the row -- so pressing Save wrote that name down, and renaming Sam to
    // Samantha then changed every screen except the button on the desk. The
    // key had opted out of following her without anybody choosing that.
    //
    // Blank here means "use whatever this points at, whenever the file is
    // built", which is the behaviour worth defaulting to and the one a person
    // leaves in place by not typing.
    label_set: key.label ?? '',
    target_name: row?.name ?? '',
    target_number: row?.number ?? '',
    dial: facts.dial ?? '',
    watch: facts.watch ?? null,
    device: facts.device ?? null,
    pickup: facts.pickup ?? null,
    mailbox: facts.mailbox ?? null,
    dtmf: Boolean(facts.dtmf),
    // Where a key is wired correctly and still needs something outside this
    // screen before it does anything. Not `missing`: the key is written.
    note: facts.note ?? null,
    profile: facts.profile ?? null,
    park: Boolean(facts.park),
    yealink_only: Boolean(spec.yealinkOnly),
    missing,
  };
}
