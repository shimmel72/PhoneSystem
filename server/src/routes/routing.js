import { Router } from 'express';
import { z } from 'zod';
import { db } from '../db/index.js';
import { HttpError, wrap, parse, optionalId } from '../lib/http.js';
import { audit } from '../lib/audit.js';
import { requireCustomerAdmin } from './extensions.js';
import { assertNumberFree, assertParkRangeFree, releaseNumbers } from '../lib/numbering.js';
import { checkDestination, destinationEnum, describeDestination } from '../lib/destinations.js';
import { numbersPointingAt } from '../lib/did-destination.js';
import {
  AGENT_SETTINGS, aiProviderName, chatWithReceptionist, intentSlug, listTemplates, retireAssistant,
  syncAssistant, telnyxCatalog, telnyxVoices, templateAsForm,
} from '../services/ai-receptionist.js';
import { throttle } from '../middleware/throttle.js';
import { assertTenantServed } from '../lib/service.js';
import { speechAllowed, PHI_REFUSALS } from '../lib/phi.js';
import { asterisk } from '../services/asterisk.js';
import { greetingsFor, greetingKindsFor, counts } from '../services/voicemail.js';
import {
  ensureBoxForGroup, renumberGroupBox, agentsOf, stats, agentStats, hourlyVolume,
} from '../services/ring-groups.js';
import { ivrMailbox, ensureBoxForIvr, renumberIvrBox, stats as ivrStats } from '../services/ivrs.js';
import { pageLegs } from '../services/call-quality.js';

/**
 * An AI receptionist answers the call in place of a person, which means the
 * caller's speech goes to whoever runs the agent.
 *
 * For an account carrying protected health information that provider is a
 * subcontractor holding PHI, and needs a Business Associate Agreement before
 * a single call reaches it. Refused at the moment somebody sets one up, where
 * the person reading the error is the one who can go and get the agreement --
 * rather than at render time, which would leave a receptionist that exists,
 * looks configured, and quietly answers nobody.
 */
function assertSpeechAllowed(def, tenant) {
  if (def.table !== 'ai_receptionists') return;
  const provider = aiProviderName() || 'the speech provider';
  const { allowed } = speechAllowed(tenant.id, provider);
  if (!allowed) throw new HttpError(422, PHI_REFUSALS.ai(provider));
}

import { IVR_MEDIA, PARK_MEDIA, assertMediaRefs, brokenRefs } from '../services/media.js';

/** Which fields of a routing row name an uploaded prompt or hold music. */
const MEDIA_FIELDS = { ivrs: IVR_MEDIA, park_groups: PARK_MEDIA };

export const router = Router();

/**
 * Call routing objects. Ring groups and IVRs share a shape -- tenant-scoped,
 * keyed by a dialable number -- so one definition table drives both instead
 * of two near-identical files.
 *
 * Queues used to be here too. They outgrew it: a queue carries the whole of
 * app_queue's option surface plus agents with their own state, none of which
 * fits a shared three-field form. See routes/queues.js.
 */
/**
 * Where one option sends a caller.
 *
 * `dest_type` was a bare string, which is how a menu option came to be
 * something that could be saved, look right on screen, and point at nothing:
 * a typo passed validation, generated a dialplan entry for a destination that
 * does not exist, and the first person to find out was a caller pressing 2 and
 * hearing the not-in-service tone. The enum comes from lib/destinations so
 * this cannot list a type the dialplan generator cannot render.
 *
 * Whether the thing it names actually exists on this account is a separate
 * check -- assertDestinations() below -- because it needs the tenant, and zod
 * does not have one.
 */
const destinationShape = z.object({
  dest_type: z.enum(destinationEnum()),
  dest_id: z.union([z.string(), z.number()]).nullable().optional(),
  /** Only for `external`: the number dialled, since there is no row to name. */
  dest_value: z.string().max(32).optional(),
});

const RESOURCES = {
  'ring-groups': {
    table: 'ring_groups',
    label: 'Ring group',
    // What a DID's destination_type calls this. Present only on the kinds an
    // inbound number can actually be pointed at -- see lib/did-destination.js.
    didType: 'ring_group',
    jsonFields: ['members', 'options'],
    // The group's mailbox is created with it and follows its number -- see
    // services/ring-groups.js for the rule that every greeting the group
    // plays is one of that mailbox's recordings.
    afterSave: async (row) => {
      ensureBoxForGroup(row);
    },
    onRenumber: (row, number) => renumberGroupBox(row, number),
    schema: z.object({
      name: z.string().min(1, 'Name is required'),
      number: z.string().regex(/^\d{2,6}$/, 'Use 2-6 digits'),
      strategy: z.enum(['ringall', 'hunt', 'memoryhunt']).optional(),
      // Keys a caller may press while the announcement plays. The same shape
      // as an IVR's options and checked by the same code, so a group can be
      // a small menu without being a second implementation of one.
      options: z.array(destinationShape.extend({
        digit: z.string().regex(/^[0-9*#]$/, 'Digit must be 0-9, * or #'),
        label: z.string().max(60).optional(),
      })).optional(),
      menu_timeout: z.coerce.number().int().min(2).max(30).optional(),
      ring_time: z.coerce.number().min(5).max(120).optional(),
      ring_timeout_enabled: z.coerce.boolean().optional(),
      // 0 is off -- a busy group sends the caller to the fallback, as before.
      // The ceiling is low on purpose: a ring group holding thirty people is a
      // queue, and the platform has queues, with agents and reporting and a
      // position announcement. Somebody who needs that number needs those.
      max_waiting: z.coerce.number().min(0).max(10).optional(),
      // 0 is off. Capped well under the ring time somebody would plausibly
      // set, because a wrap-up longer than the caller will wait is a member
      // who has silently left the group.
      wrap_up_seconds: z.coerce.number().min(0).max(300).optional(),
      members: z.array(z.string()).optional(),
      fallback_type: z.enum(['voicemail', 'extension', 'hangup']).optional(),
      fallback_id: optionalId(),
    }),
  },
  ivrs: {
    table: 'ivrs',
    label: 'IVR menu',
    didType: 'ivr',
    jsonFields: ['options'],
    // Stored as JSON like `options`, but a single object rather than a list,
    // so an empty string means "hang up" instead of "[]".
    objectFields: ['timeout_dest', 'invalid_dest'],
    // The menu's greeting is a recording in the mailbox numbered like it --
    // see services/ivrs.js -- so the mailbox is created with the menu and
    // follows its number.
    afterSave: async (row) => {
      ensureBoxForIvr(row);
    },
    onRenumber: (row, number) => renumberIvrBox(row, number),
    // What the list shows about the greeting: which recording would play,
    // rather than the sound-file path the row happens to hold.
    decorate: (row) => {
      const box = ivrMailbox(row);
      const present = box
        ? Object.fromEntries(greetingsFor(box, ['temp', 'name']).map((g) => [g.kind, g.present]))
        : {};
      return {
        greeting_state: present.temp ? 'temporary' : present.name ? 'recorded' : 'file',
        mailbox_id: box?.id ?? null,
      };
    },
    schema: z.object({
      name: z.string().min(1, 'Name is required'),
      number: z.string().regex(/^\d{2,6}$/, 'Use 2-6 digits'),
      greeting: z.string().optional(),
      timeout: z.coerce.number().min(1).max(60).optional(),
      invalid_retries: z.coerce.number().min(1).max(10).optional(),
      direct_dial: z.coerce.boolean().optional(),
      // Seconds a key that starts an extension waits for more digits.
      digit_timeout: z.coerce.number().min(1).max(10).optional(),
      // "Press star to hear this again." Empty is no such key.
      repeat_digit: z.string().regex(/^[0-9*#]?$/, 'The replay key is one of 0-9, * or #').optional(),
      options: z.array(destinationShape.extend({
        digit: z.string().regex(/^[0-9*#]$/, 'Digit must be 0-9, * or #'),
        label: z.string().max(60).optional(),
      })).optional(),
      // Null clears it, which is how a menu goes back to hanging up.
      timeout_dest: destinationShape.nullable().optional(),
      invalid_dest: destinationShape.nullable().optional(),
    }),
  },
  'ai-receptionists': {
    table: 'ai_receptionists',
    label: 'AI receptionist',
    didType: 'ai_receptionist',
    jsonFields: ['options'],
    objectFields: ['fallback_dest', 'unresolved_dest', 'agent_settings'],
    // The agent at the provider is written from the row on every save, so
    // what it offers cannot drift from what the dialplan routes. It records
    // its outcome on the row and never throws -- Telnyx being down is no
    // reason somebody cannot edit their own routing.
    afterSave: (row) => syncAssistant(row.id),
    // Only the agent the portal created; a customer's own assistant_id is
    // never touched. Best-effort: an orphan at the provider costs a listing,
    // a delete refused because Telnyx is down costs somebody their afternoon.
    beforeDelete: (row) => retireAssistant(row),
    schema: z.object({
      name: z.string().min(1, 'Name is required'),
      number: z.string().regex(/^\d{2,6}$/, 'Use 2-6 digits'),
      greeting: z.string().max(500).optional(),
      // The persona and the house rules. Long, because this is where "we are
      // closed on Fridays" and "never quote a price" live, and a field too
      // short to hold those makes the agent worse than a menu.
      // Telnyx's own templates run to 17,000 characters -- FAQs, hold
      // handling, how to read out numbers -- and a limit below that would
      // cut a template off mid-sentence.
      instructions: z.string().max(32000).optional(),
      // Telnyx's longest voice is 66 characters (Azure's named variants).
      voice: z.string().trim().max(120).optional(),
      language: z.string().max(12).optional(),
      assistant_id: z.string().max(120).optional(),
      // Five minutes by default. An agent that stops responding must not hold
      // a call open indefinitely -- somebody is waiting, a channel is held,
      // and on a metered provider it is money.
      max_seconds: z.coerce.number().min(30).max(1800).optional(),
      options: z.array(destinationShape.extend({
        intent: z.string().min(1, 'Give the option a name the agent can transfer to').max(60),
        label: z.string().max(120).optional(),
        // Optional, and the thing that stops a receptionist trapping people:
        // a caller who has given up on talking presses a key instead.
        digit: z.string().regex(/^[0-9*#]$/, 'Digit must be 0-9, * or #').or(z.literal('')).optional(),
      })).optional(),
      fallback_dest: destinationShape.nullable().optional(),
      unresolved_dest: destinationShape.nullable().optional(),
      status: z.enum(['active', 'disabled']).optional(),
      // Everything else Telnyx's assistant editor sets -- model, voice,
      // transcription, turn-taking, tools, insights -- held to the allowlist
      // in services/ai-receptionist.js. Null clears it back to the defaults.
      agent_settings: AGENT_SETTINGS.nullable().optional(),
    }),
  },

  /**
   * Answering somebody else's ringing phone.
   *
   * No number, which is why `orderBy` exists: a pickup group is not somewhere
   * you dial, it is who may answer whom. Members get each other's calls via
   * *8, and any line can be picked up directly with **<extension>.
   */
  'pickup-groups': {
    table: 'pickup_groups',
    label: 'Pickup group',
    jsonFields: ['members'],
    orderBy: 'name',
    numberless: true,
    schema: z.object({
      name: z.string().min(1, 'Name is required').max(60),
      members: z.array(z.string()).optional(),
    }),
  },

  /**
   * Somewhere to put a call down and collect it elsewhere.
   *
   * The slot range is derived rather than asked for twice: start and count,
   * so it cannot be saved with an end before its beginning.
   */
  'park-groups': {
    table: 'park_groups',
    label: 'Park group',
    jsonFields: [],
    orderBy: 'name',
    numberless: true,
    schema: z.object({
      name: z.string().min(1, 'Name is required').max(60),
      park_ext: z.string().regex(/^\d{2,6}$/, 'Use 2-6 digits'),
      start_slot: z.coerce.number().min(10).max(999999),
      slots: z.coerce.number().min(1).max(100).optional(),
      // Under 30s and a call comes back before anybody has walked to the
      // phone; over an hour and a forgotten caller is holding a channel all
      // afternoon.
      timeout: z.coerce.number().min(30).max(3600).optional(),
      return_type: z.enum(['origin', 'extension', 'ring_group', 'queue', 'ivr', 'voicemail', 'hangup']).optional(),
      return_id: optionalId(),
      // And when it goes back to whoever parked it and they do not answer.
      // Asterisk's own answer there is to hang up on the caller.
      no_answer_type: z
        .enum(['operator', 'extension', 'ring_group', 'queue', 'ivr', 'voicemail', 'hangup'])
        .optional(),
      no_answer_id: optionalId(),
      music_class: z.string().max(60).optional(),
    }),
  },

  /**
   * One-way announcement to a set of desk phones.
   *
   * Distinct from the paging *adapter* under Resources, which is one overhead
   * speaker on an ATA. Both auto-answer the same way.
   */
  'paging-groups': {
    table: 'paging_groups',
    label: 'Paging group',
    jsonFields: ['members'],
    schema: z.object({
      name: z.string().min(1, 'Name is required').max(60),
      number: z.string().regex(/^\d{2,6}$/, 'Use 2-6 digits'),
      members: z.array(z.string()).optional(),
      duplex: z.coerce.boolean().optional(),
      skip_busy: z.coerce.boolean().optional(),
      announce: z.coerce.boolean().optional(),
    }),
  },
};

function resource(req) {
  const def = RESOURCES[req.params.resource];
  if (!def) throw new HttpError(404, 'Unknown routing resource');
  return def;
}

const hydrate = (def) => (row) => {
  if (!row) return row;
  const out = { ...row };
  for (const f of def.jsonFields) {
    try {
      out[f] = JSON.parse(row[f] ?? '[]');
    } catch {
      out[f] = [];
    }
  }
  for (const f of def.objectFields ?? []) {
    try {
      out[f] = row[f] ? JSON.parse(row[f]) : null;
    } catch {
      out[f] = null;
    }
  }
  // What each option points at, in words, resolved now rather than stored
  // beside the id -- a renamed ring group would otherwise leave every menu
  // still showing the name it had when somebody picked it.
  if (
    (def.table === 'ivrs' || def.table === 'ai_receptionists' || def.table === 'ring_groups')
    && Array.isArray(out.options)
  ) {
    out.options = out.options.map((o) => ({
      ...o,
      dest_label: describeDestination(row.tenant_id, {
        type: o.dest_type,
        id: o.dest_id,
        value: o.dest_value,
      }),
    }));
  }
  return out;
};

/**
 * Every destination on this save, checked against the account making it.
 *
 * Refused rather than saved-and-warned. A menu option that points at nothing
 * is not a mistake somebody discovers on the screen they typed it into -- it
 * is discovered by a caller, weeks later, pressing 2 and getting the
 * not-in-service tone. The moment the mistake is visible is the moment the
 * form is submitted, and that is the only moment anybody is in a position to
 * fix it.
 *
 * Duplicate digits are the same class of problem wearing different clothes:
 * two options both claiming 1 generate two dialplan entries for the same
 * extension, Asterisk takes the first, and the second silently does nothing.
 */
function assertDestinations(tenantId, body) {
  const problems = [];

  // A menu option is named by its digit; a receptionist option by the word the
  // agent transfers to. Same check either way -- what changes is only what to
  // call the option in the message, and which collisions matter.
  const digits = new Set();
  const intents = new Set();
  for (const opt of body.options ?? []) {
    const isIntent = opt.intent !== undefined;
    let name = `Option ${opt.digit}`;

    if (isIntent) {
      // The intent becomes a dialplan extension and the target of a transfer
      // the *agent* chooses, so what it can contain is checked here rather
      // than trusted. A name that cannot be made into one is refused now --
      // saved and skipped at render time would be an option that exists on
      // screen, is offered to callers by the agent, and reaches nothing.
      const slug = intentSlug(opt.intent);
      if (!slug) {
        problems.push(
          `"${opt.intent}" cannot be used as an option name. Use letters, digits and hyphens, starting with a letter -- "billing" or "new-patients".`,
        );
        continue;
      }
      name = `Option "${slug}"`;
      if (intents.has(slug)) {
        problems.push(`Two options are both called "${slug}". The agent could not tell them apart.`);
      }
      intents.add(slug);
      if (opt.digit) {
        if (digits.has(opt.digit)) {
          problems.push(`Two options both use ${opt.digit}. A key can only mean one thing.`);
        }
        digits.add(opt.digit);
      }
    } else {
      if (digits.has(opt.digit)) {
        problems.push(`Two options both use ${opt.digit}. A digit can only mean one thing.`);
      }
      digits.add(opt.digit);
    }

    const why = checkDestination(tenantId, {
      type: opt.dest_type,
      id: opt.dest_id,
      value: opt.dest_value,
    });
    if (why) problems.push(`${name}: ${why}`);
  }

  // A replay key that is also an option would be two meanings for one press.
  // The option would win in the dialplan; refusing here is kinder than
  // silently ignoring the replay somebody just set.
  if (body.repeat_digit && (body.options ?? []).some((o) => String(o.digit) === body.repeat_digit)) {
    problems.push(`${body.repeat_digit} is both the replay key and an option. A key can only mean one thing.`);
  }

  // Ring group members, which were never checked at all. They are extension
  // *numbers* in a JSON list, so a typo -- or a member whose line has since
  // been disabled -- saved cleanly and rendered a Dial() to an endpoint that
  // does not exist. The group still rang everybody else, which is why nobody
  // noticed from the outside; the missing member just never got calls.
  if (Array.isArray(body.members)) {
    for (const number of body.members) {
      const ext = db
        .prepare(
          `SELECT e.status, u.status AS holder_status, u.name AS holder
             FROM extensions e
             LEFT JOIN users u ON u.id = e.user_id
            WHERE e.tenant_id = ? AND e.number = ?`,
        )
        .get(Number(tenantId), String(number));
      if (!ext) problems.push(`${number} is not an extension on this account, so it cannot be a member.`);
      else if (ext.status !== 'active') {
        problems.push(`Extension ${number} is disabled, so it cannot be a member -- it would never ring.`);
      } else if (ext.holder_status && ext.holder_status !== 'active') {
        // The line is fine and its person is switched off, which comes to the
        // same thing: no service, so no ring.
        problems.push(`Extension ${number} belongs to ${ext.holder}, whose login is disabled -- it would never ring.`);
      }
    }
  }

  // The ring group's own fallback, which predates the shared vocabulary and
  // carries its type in a different field -- so the loop below never saw it.
  if (body.fallback_type && body.fallback_type !== 'hangup') {
    // A mailbox fallback that names no mailbox is the group's own -- the one
    // numbered like the group, which renderVoicemail lands on -- so there is
    // nothing to check. Asking for an id here refused every save of a group
    // left on the default, with "choose which voicemail" for a choice that
    // had been made.
    const ownMailbox = body.fallback_type === 'voicemail' && body.fallback_id == null;
    if (!ownMailbox) {
      const why = checkDestination(tenantId, { type: body.fallback_type, id: body.fallback_id });
      if (why) problems.push(`Where an unanswered call goes: ${why}`);
    }
  }

  // A park group's timed-out call. `origin` needs no target -- it goes back
  // to whoever parked it, which is a channel and not a row.
  if (body.return_type && !['origin', 'hangup'].includes(body.return_type)) {
    const why = checkDestination(tenantId, { type: body.return_type, id: body.return_id });
    if (why) problems.push(`Where a call left parked too long goes: ${why}`);
  }

  // `operator` needs no target either: it resolves to the account's own
  // press-0 destination at render time, so it follows that setting rather
  // than pinning a copy of it here.
  if (body.no_answer_type && !['operator', 'hangup'].includes(body.no_answer_type)) {
    const why = checkDestination(tenantId, { type: body.no_answer_type, id: body.no_answer_id });
    if (why) problems.push(`Where a caller goes when the parker does not answer: ${why}`);
  }

  for (const [field, what] of [
    ['timeout_dest', 'no entry'],
    ['invalid_dest', 'invalid entry'],
    ['fallback_dest', 'the agent being unreachable'],
    ['unresolved_dest', 'the agent not routing the call'],
  ]) {
    const dest = body[field];
    if (!dest) continue;
    const why = checkDestination(tenantId, {
      type: dest.dest_type,
      id: dest.dest_id,
      value: dest.dest_value,
    });
    if (why) problems.push(`Where a caller goes on ${what}: ${why}`);
  }

  if (problems.length) throw new HttpError(422, problems.join(' '));
}

router.get(
  '/:resource',
  wrap(async (req, res) => {
    const def = resource(req);
    const tenant = req.scope.resolveTenant(req);
    const rows = db
      .prepare(`SELECT * FROM ${def.table} WHERE tenant_id = ? ORDER BY ${def.orderBy ?? 'number'}`)
      .all(tenant.id);

    // Which outside numbers ring each of these. Sent with the list rather than
    // fetched per row, and empty for the kinds a DID cannot be pointed at --
    // a pickup group has no number of its own for anything to reach.
    const byRow = def.didType ? numbersPointingAt(tenant.id, def.didType) : new Map();

    res.json({
      data: rows.map((r) => ({
        ...hydrate(def)(r),
        ...(def.decorate ? def.decorate(r) : {}),
        // Uploaded files the row names that are no longer there.
        ...(MEDIA_FIELDS[def.table] ? { media_problems: brokenRefs(r.tenant_id, MEDIA_FIELDS[def.table], r) } : {}),
        numbers: byRow.get(r.id) ?? [],
      })),
      // What a caller from outside would be pointed at, so the screen does not
      // have to carry its own copy of which tabs can own a number.
      did_type: def.didType ?? null,
    });
  }),
);

router.post(
  '/:resource',
  wrap(async (req, res) => {
    const def = resource(req);
    const tenant = req.scope.resolveTenant(req);
    // Nothing new is assigned to an account with no service behind it.
    assertTenantServed(tenant, `add a ${def.label.toLowerCase()}`);
    requireCustomerAdmin(req);
    const body = parse(def.schema, req.body);

    assertNumberFree(tenant.id, body.number);
    // A lot takes a block, not a number -- see assertParkRangeFree.
    if (def.table === 'park_groups') assertParkRangeFree(tenant.id, body);
    assertDestinations(tenant.id, body);
    assertSpeechAllowed(def, tenant);
    if (MEDIA_FIELDS[def.table]) assertMediaRefs(tenant.id, MEDIA_FIELDS[def.table], body);

    const values = { ...body };
    for (const f of def.jsonFields) values[f] = JSON.stringify(body[f] ?? []);
    for (const f of def.objectFields ?? []) {
      if (values[f] !== undefined) values[f] = values[f] ? JSON.stringify(values[f]) : '';
    }
    const columns = Object.keys(values);
    const info = db
      .prepare(
        `INSERT INTO ${def.table} (tenant_id, ${columns.join(', ')})
         VALUES (?, ${columns.map(() => '?').join(', ')})`,
      )
      .run(tenant.id, ...columns.map((c) => normalize(values[c])));

    // After the commit, so a provider outage cannot fail the save -- and
    // awaited, so the response says what actually happened to the agent
    // rather than promising a sync that already failed.
    if (def.afterSave) {
      await def.afterSave(db.prepare(`SELECT * FROM ${def.table} WHERE id=?`).get(info.lastInsertRowid));
    }

    audit(req, {
      action: `${def.table}.created`,
      entity: def.table,
      entityId: info.lastInsertRowid,
      tenantId: tenant.id,
      detail: { name: body.name, number: body.number },
    });
    res
      .status(201)
      .json({ data: hydrate(def)(db.prepare(`SELECT * FROM ${def.table} WHERE id=?`).get(info.lastInsertRowid)) });
  }),
);

router.patch(
  '/:resource/:id',
  wrap(async (req, res) => {
    const def = resource(req);
    const row = load(req, def);
    requireCustomerAdmin(req);
    const body = parse(def.schema.partial(), req.body);
    if (body.number && body.number !== row.number) {
      assertNumberFree(row.tenant_id, body.number, { ignore: { table: def.table, id: row.id } });
    }
    if (def.table === 'park_groups') {
      // Merged with the row, because a patch that moves only the start slot
      // still has to be checked against the park extension it is keeping.
      assertParkRangeFree(
        row.tenant_id,
        { ...row, ...body },
        { ignore: { table: def.table, id: row.id } },
      );
    }
    assertDestinations(row.tenant_id, body);
    if (MEDIA_FIELDS[def.table]) assertMediaRefs(row.tenant_id, MEDIA_FIELDS[def.table], body, row);

    // Anything the row carries with it under its number -- a ring group's
    // mailbox, spool folder and all -- moves first. Before the update, so a
    // move that is refused leaves nothing half-done: the number the group
    // shows is still the number its recordings are filed under.
    if (def.onRenumber && body.number && body.number !== row.number) {
      def.onRenumber(row, body.number);
    }

    const sets = [];
    const params = [];
    for (const [key, value] of Object.entries(body)) {
      if (value === undefined) continue;
      sets.push(`${key} = ?`);
      if (def.jsonFields.includes(key)) params.push(JSON.stringify(value));
      // null is how a destination is cleared, and '' is what the column holds
      // for "nothing set" -- JSON.stringify(null) would write the string
      // "null", which parses back to a truthy-looking nothing.
      else if ((def.objectFields ?? []).includes(key)) params.push(value ? JSON.stringify(value) : '');
      else params.push(normalize(value));
    }
    if (!sets.length) throw new HttpError(400, 'Nothing to change');
    params.push(row.id);
    db.prepare(`UPDATE ${def.table} SET ${sets.join(', ')} WHERE id = ?`).run(...params);

    if (def.afterSave) {
      await def.afterSave(db.prepare(`SELECT * FROM ${def.table} WHERE id=?`).get(row.id));
    }

    audit(req, {
      action: `${def.table}.updated`,
      entity: def.table,
      entityId: row.id,
      tenantId: row.tenant_id,
      detail: body,
    });
    res.json({ data: hydrate(def)(db.prepare(`SELECT * FROM ${def.table} WHERE id=?`).get(row.id)) });
  }),
);

/**
 * What a ring group owns beyond its settings: the mailbox its greetings live
 * in, the people in it as they are right now, and how it has been doing.
 *
 * Three reads, each its own path rather than folded into the row, because
 * two of them ask the switch and one of them writes: the mailbox is created
 * here if the group somehow has none, which is the one place that can be
 * true -- a group made before the rule, on an install whose migrate did not
 * run as the service account.
 */
router.get(
  '/ring-groups/:id/mailbox',
  wrap(async (req, res) => {
    const row = load(req, RESOURCES['ring-groups']);
    const box = ensureBoxForGroup(row);
    res.json({
      data: {
        ...box,
        // Same shape as /voicemail/boxes, so the same components read it.
        pin: undefined,
        has_pin: Boolean(box.pin),
        shared: true,
        general: true,
        greetings: greetingsFor(box, greetingKindsFor(box)),
        ...counts(box.id),
      },
    });
  }),
);

router.get(
  '/ring-groups/:id/agents',
  wrap(async (req, res) => {
    const row = load(req, RESOURCES['ring-groups']);
    res.json({ data: await agentsOf(row, { driver: asterisk() }) });
  }),
);

router.get(
  '/ring-groups/:id/stats',
  wrap(async (req, res) => {
    const row = load(req, RESOURCES['ring-groups']);
    const days = Math.min(Math.max(Number(req.query.days) || 7, 1), 90);
    res.json({
      data: {
        ...stats(row.id, { days }),
        agents: agentStats(row.id, { days }),
        hourly: hourlyVolume(row.id, { days }),
      },
    });
  }),
);

/**
 * What happened on the last pages to this group, phone by phone: how many
 * packets the switch sent each phone and where, how many came back, and the
 * verdict. This is the evidence a silent page leaves, and until now it lived
 * only in the switch console during the page itself.
 */
router.get(
  '/paging-groups/:id/pages',
  wrap(async (req, res) => {
    const row = load(req, RESOURCES['paging-groups']);
    res.json({ data: pageLegs(row.id, { limit: req.query.limit }) });
  }),
);

/** A menu's mailbox -- where its greeting lives -- and what callers did with it. */
router.get(
  '/ivrs/:id/mailbox',
  wrap(async (req, res) => {
    const row = load(req, RESOURCES.ivrs);
    const box = ensureBoxForIvr(row);
    res.json({
      data: {
        ...box,
        pin: undefined,
        has_pin: Boolean(box.pin),
        shared: true,
        general: true,
        greetings: greetingsFor(box, greetingKindsFor(box)),
        ...counts(box.id),
      },
    });
  }),
);

router.get(
  '/ivrs/:id/stats',
  wrap(async (req, res) => {
    const row = load(req, RESOURCES.ivrs);
    const days = Math.min(Math.max(Number(req.query.days) || 7, 1), 90);
    res.json({ data: ivrStats(row.id, { days }) });
  }),
);

/**
 * Pushes one receptionist's agent to the provider again.
 *
 * For the rows saved while Telnyx was down or before the key was set: the
 * routing is fine, the agent at the provider is stale or absent, and after
 * the fix somebody needs a way to push without pretending to edit something.
 */
router.post(
  '/ai-receptionists/:id/sync',
  wrap(async (req, res) => {
    const def = RESOURCES['ai-receptionists'];
    const row = load(req, def);
    requireCustomerAdmin(req);
    const result = await syncAssistant(row.id);
    audit(req, {
      action: 'ai_receptionists.agent_synced',
      entity: 'ai_receptionists',
      entityId: row.id,
      tenantId: row.tenant_id,
      detail: { result: result.status, error: result.error },
    });
    res.json({
      data: {
        ...result,
        row: hydrate(def)(db.prepare('SELECT * FROM ai_receptionists WHERE id=?').get(row.id)),
      },
    });
  }),
);

/**
 * Starting a receptionist from an assistant on the Telnyx account.
 *
 * Telnyx's API has no endpoint for its portal's starter templates, so these
 * are the account's own assistants -- see listTemplates for which ones a
 * login may see, and why everything already answering for a receptionist is
 * left out. Administrators only: it is the first step of editing one.
 */
router.get(
  '/ai-receptionists/telnyx/templates',
  wrap(async (req, res) => {
    requireCustomerAdmin(req);
    res.json({ data: await listTemplates({ operator: req.user.role === 'super_admin' }) });
  }),
);

/** One of those assistants, as the receptionist form's fields, with what did not carry over. */
router.get(
  '/ai-receptionists/telnyx/templates/:assistantId',
  wrap(async (req, res) => {
    requireCustomerAdmin(req);
    const id = String(req.params.assistantId);
    if (!/^[A-Za-z0-9_-]{1,120}$/.test(id)) throw new HttpError(404, 'That assistant is not one you can start from');
    res.json({ data: await templateAsForm(id, { operator: req.user.role === 'super_admin' }) });
  }),
);

/** The models and insight groups Telnyx offers, for the editor's pickers. */
router.get(
  '/ai-receptionists/telnyx/catalog',
  wrap(async (req, res) => {
    requireCustomerAdmin(req);
    res.json({ data: await telnyxCatalog() });
  }),
);

/** Every voice Telnyx offers an assistant, by provider and model, for the voice pickers. */
router.get(
  '/ai-receptionists/telnyx/voices',
  wrap(async (req, res) => {
    requireCustomerAdmin(req);
    res.json({ data: await telnyxVoices() });
  }),
);

/**
 * A typed test conversation with the receptionist's agent, as it was last
 * saved. Throttled: each message is a model call on the platform's account,
 * and a page left sending in a loop should cost a minute, not a bill.
 */
router.post(
  '/ai-receptionists/:id/chat',
  throttle({ name: 'ai-chat', limit: 20, windowMs: 60_000, keyBy: (req) => `user-${req.user?.id}` }),
  wrap(async (req, res) => {
    const row = load(req, RESOURCES['ai-receptionists']);
    requireCustomerAdmin(req);
    const body = parse(
      z.object({
        content: z.string().trim().min(1, 'Type something to say').max(2000),
        conversation_id: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/, 'Start a new conversation'),
      }),
      req.body,
    );
    res.json({ data: await chatWithReceptionist(row, { content: body.content, conversationId: body.conversation_id }) });
  }),
);

router.delete(
  '/:resource/:id',
  wrap(async (req, res) => {
    const def = resource(req);
    const row = load(req, def);
    requireCustomerAdmin(req);

    // Deleting this used to be refused while a number pointed at it, which
    // left the only way forward as "go and re-point every number first" --
    // work the system can do itself, and an error that told you to do it
    // without saying which numbers.
    //
    // The number is released instead. It is an asset the account pays for and
    // may have advertised for years; what went is the thing that answered it,
    // so it goes back to Phone numbers as unassigned, which is where somebody
    // would look for it.
    // Only the types a DID can point at. A pickup or park group is not a
    // destination, and asking to release numbers pointing at one would bind
    // an undefined type into the statement.
    const type = singular(def.table);
    const freed = type ? releaseNumbers(type, row.id) : 0;

    if (def.beforeDelete) await def.beforeDelete(row);
    db.prepare(`DELETE FROM ${def.table} WHERE id = ?`).run(row.id);
    audit(req, {
      action: `${def.table}.deleted`,
      entity: def.table,
      entityId: row.id,
      tenantId: row.tenant_id,
      detail: { name: row.name },
    });
    // Said back, because a number quietly changing where it lands is exactly
    // the kind of thing somebody needs to be told about.
    res.json({ ok: true, numbers_released: freed });
  }),
);

function load(req, def) {
  const row = db.prepare(`SELECT * FROM ${def.table} WHERE id = ?`).get(Number(req.params.id));
  if (!row) throw new HttpError(404, `${def.label} not found`);
  req.scope.assertTenant(row.tenant_id);
  return row;
}

const normalize = (v) => (typeof v === 'boolean' ? (v ? 1 : 0) : v);
const singular = (table) =>
  ({ ring_groups: 'ring_group', ivrs: 'ivr', ai_receptionists: 'ai_receptionist' })[table];
