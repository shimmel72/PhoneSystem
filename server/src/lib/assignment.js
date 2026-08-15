import { db } from '../db/index.js';
import { HttpError } from './http.js';
import { isE164, normalizeE164 } from '../services/caller-id.js';

/**
 * What an extension is assigned to.
 *
 * An extension is a number in the tenant's dialplan, and a number can land on
 * anything the switch can reach: a person's handsets, a ring group, a queue,
 * a menu, a mailbox, a fax line, or a number somewhere else entirely. Before
 * this, the only one of those an extension could be was a person -- so a
 * company wanting 100 to reach the front desk group had to route a DID to it
 * and had no internal number for it at all.
 *
 * One table drives validation here, the dialplan renderer, and the picker in
 * the portal, so a type cannot be accepted by the API and then land nowhere.
 */
export const ASSIGNMENT_TYPES = [
  {
    type: 'user',
    label: 'A person',
    // The default and the shape every extension had before this existed: the
    // devices registered on the line ring.
    table: null,
  },
  { type: 'ring_group', label: 'Ring group', table: 'ring_groups', named: 'name', hint: 'number' },
  { type: 'queue', label: 'Call queue', table: 'queues', named: 'name', hint: 'number', live: true },
  { type: 'ivr', label: 'IVR menu', table: 'ivrs', named: 'name', hint: 'number' },
  // Including the mailboxes that belong to a line. "Leave a message for
  // Dana" is a real number to want, and refusing it here would only push
  // somebody into building a second mailbox that collects the same messages
  // in a different place.
  {
    type: 'voicemail',
    label: 'Voicemail box',
    table: 'voicemail_boxes',
    named: 'name',
    hint: 'mailbox',
    live: true,
  },
  { type: 'fax', label: 'Fax line', table: 'fax_lines', named: 'name', live: true },
  { type: 'external', label: 'An outside number', table: null },
  { type: 'unassigned', label: 'Nothing yet', table: null },
];

const BY_TYPE = new Map(ASSIGNMENT_TYPES.map((a) => [a.type, a]));

export const ASSIGNMENT_NAMES = ASSIGNMENT_TYPES.map((a) => a.type);

/**
 * Validates a requested assignment against the tenant it is being made in,
 * and returns the three columns to store.
 *
 * The tenant check is the one that matters: without it an administrator could
 * point their own extension at another company's queue by id, and the
 * generated dialplan would happily Goto a context that is not theirs.
 *
 * `current` supplies the parts of the assignment a partial update did not
 * mention, so PATCHing only the display name does not silently unassign a
 * line.
 */
export function resolveAssignment(tenantId, requested, current = {}) {
  const type = requested.assigned_type ?? current.assigned_type ?? 'user';
  const spec = BY_TYPE.get(type);
  if (!spec) {
    throw new HttpError(422, `${type} is not something a call can land on`);
  }

  if (type === 'user') {
    // user_id is handled by the caller: it carries the seat, the plan and the
    // line capacity, and none of that belongs here.
    return { assigned_type: 'user', assigned_id: null, assigned_value: '' };
  }

  if (type === 'unassigned') {
    return { assigned_type: 'unassigned', assigned_id: null, assigned_value: '' };
  }

  if (type === 'external') {
    const raw = String(
      (requested.assigned_value !== undefined
        ? requested.assigned_value
        : current.assigned_value) ?? '',
    ).trim();
    const wanted = normalizeE164(raw);
    // Stricter than the caller-id field deliberately. That one may only name
    // a number the account already holds, so a mistyped one is caught by the
    // list. This one is dialled at the carrier, and "555-0199" normalises to
    // the perfectly well-formed +5550199 -- a number in nobody's country that
    // the switch would happily try. Insisting on the country code is the only
    // thing standing between a local number typed out of habit and a call
    // that leaves the building and goes nowhere.
    if (!isE164(wanted) || (!raw.startsWith('+') && wanted.length < 12)) {
      throw new HttpError(
        422,
        'Enter the outside number in full, with its country code -- e.g. +12125550100',
      );
    }
    return { assigned_type: 'external', assigned_id: null, assigned_value: wanted };
  }

  const id =
    requested.assigned_id !== undefined ? requested.assigned_id : current.assigned_id;
  if (!id) throw new HttpError(422, `Choose which ${spec.label.toLowerCase()} this extension rings`);
  const row = db
    .prepare(`SELECT id FROM ${spec.table} WHERE id = ? AND tenant_id = ?`)
    .get(Number(id), Number(tenantId));
  // Not 404: the extension exists, the request is what is wrong. Same answer
  // whether the row is missing or belongs to another company, so this cannot
  // be used to enumerate another tenant's queues.
  if (!row) throw new HttpError(422, `That ${spec.label.toLowerCase()} is not on this account`);
  return { assigned_type: type, assigned_id: row.id, assigned_value: '' };
}

/**
 * What an assignment actually points at, resolved for display.
 *
 * Resolved on the server rather than in the page for the same reason the
 * recording policy is: `ring_group 4` tells nobody anything, and a target
 * that has since been deleted has to read as a broken line rather than as a
 * blank one.
 */
export function describeAssignment(ext) {
  const type = ext.assigned_type ?? 'user';
  const spec = BY_TYPE.get(type);
  if (!spec) return { type, label: type, target: null, warning: `Unknown assignment: ${type}` };

  if (type === 'user' || type === 'unassigned') {
    return { type, label: spec.label, target: null, warning: null };
  }
  if (type === 'external') {
    return {
      type,
      label: spec.label,
      target: ext.assigned_value,
      warning: ext.assigned_value ? null : 'No outside number is set, so this line rings nowhere',
    };
  }

  const row = ext.assigned_id
    ? db
        .prepare(`SELECT ${spec.named} AS name FROM ${spec.table} WHERE id = ? AND tenant_id = ?`)
        .get(ext.assigned_id, ext.tenant_id)
    : null;
  return {
    type,
    label: spec.label,
    target: row?.name ?? null,
    warning: row
      ? null
      : `This line points at a ${spec.label.toLowerCase()} that no longer exists, so callers reach nothing`,
  };
}

/**
 * Everything on this account a call can land on, grouped by type.
 *
 * One request rather than the five the picker would otherwise make, and --
 * more to the point -- one definition. A page that assembled this list itself
 * would be a second opinion about what an extension may point at, and the
 * first time the two disagreed it would be a saved form that fails validation
 * with no way to satisfy it.
 */
export function assignmentTargets(tenantId) {
  const out = {};
  for (const spec of ASSIGNMENT_TYPES) {
    if (!spec.table) continue;
    // Only what the switch would actually accept. A disabled queue or an
    // inactive fax line renders as a warning in the dialplan, so offering it
    // in the picker would be offering a choice that quietly does not work.
    const live = spec.live ? `AND status = 'active'` : '';
    out[spec.type] = db
      .prepare(
        `SELECT id, ${spec.named} AS name${spec.hint ? `, ${spec.hint} AS hint` : ''}
           FROM ${spec.table}
          WHERE tenant_id = ? ${live} ORDER BY ${spec.named}`,
      )
      .all(Number(tenantId));
  }
  return out;
}

/** Whether this assignment rings the devices registered on the line. */
export function ringsDevices(ext) {
  return (ext.assigned_type ?? 'user') === 'user';
}
