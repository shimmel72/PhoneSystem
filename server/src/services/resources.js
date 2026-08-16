import { db } from '../db/index.js';
import { encrypt } from '../lib/secrets.js';
import { HttpError } from '../lib/http.js';
import { randomPin as pin } from '../lib/slug.js';
import { assertNumberFree } from '../lib/numbering.js';
import { sipSecret } from '../lib/slug.js';

/**
 * Resources: the things on an account that are not a person.
 *
 * A fax machine on an adapter, a number that only forwards, a mailbox a
 * department shares, a fax line with no hardware at all. They are grouped
 * because of what they have in common operationally rather than technically:
 * nobody owns them, so nobody notices when they break, and they are created
 * in tens rather than one at a time -- a practice moving in brings forty fax
 * numbers, not one.
 *
 * That second point is why bulk creation is the centre of this module rather
 * than an afterthought. Creating forty of anything through a form forty times
 * is how numbering collisions and half-finished rows get made.
 *
 * The four kinds map onto tables that already existed, deliberately:
 *
 *   fax_ata  -- a device (kind fax_ata) on an extension (kind fax)
 *   virtual  -- an extension (kind virtual) with no device, on purpose
 *   mailbox  -- a voicemail box no single person holds
 *   web_fax  -- a fax_lines row, no hardware
 *
 * Nothing here invents a parallel world: a virtual extension is an extension
 * and appears on the extensions screen too. What this adds is the *intent*,
 * which the database could not previously record -- and without it a line
 * with no handset is indistinguishable from a line somebody forgot to set up.
 */

export const KINDS = ['fax_ata', 'virtual', 'mailbox', 'web_fax'];

export const EXTENSION_KINDS = ['user', 'virtual', 'fax'];

/** How fax can travel on an adapter, worst option last. */
export const FAX_MODES = [
  {
    value: 't38',
    label: 'T.38',
    hint: 'Fax is demodulated and carried as data. What carriers want, and what survives a lossy path.',
  },
  {
    value: 'passthrough',
    label: 'G.711 passthrough',
    hint: 'Tones ride inside the audio. Works only on a clean path with no transcoding, and fails looking like a broken machine.',
  },
];

// ------------------------------------------------------------- numbering ---

/**
 * The next `count` free numbers at or above `from`, in this tenant's dialable
 * space.
 *
 * Allocated up front and as a block, because the alternative -- letting each
 * creation pick its own -- means a bulk run of forty can collide with itself
 * halfway through and leave twenty made and twenty not.
 *
 * `assertNumberFree` covers extensions, ring groups, queues and IVRs; this
 * asks it rather than querying extensions alone, so a block cannot be handed
 * out over the top of a queue.
 */
export function allocateNumbers(tenantId, { from, count }) {
  const start = Number(from);
  if (!Number.isInteger(start) || start < 10) {
    throw new HttpError(422, 'Start the range at a real extension number, e.g. 8000');
  }
  if (!Number.isInteger(count) || count < 1 || count > 200) {
    // 200 is not a technical limit; it is the point past which somebody has
    // almost certainly typed the wrong thing, and undoing a bulk run is
    // considerably more work than doing it.
    throw new HttpError(422, 'Create between 1 and 200 at a time');
  }

  const digits = String(start).length;
  const taken = new Set(
    ['extensions', 'ring_groups', 'queues', 'ivrs'].flatMap((table) =>
      db.prepare(`SELECT number FROM ${table} WHERE tenant_id = ?`).all(Number(tenantId)).map((r) => r.number),
    ),
  );

  const numbers = [];
  // Bounded so a range with nothing free fails rather than spinning. The
  // ceiling keeps every number the same length as the one asked for, because
  // a block that silently grows from 8999 to 9000 has left the range the
  // customer picked.
  const ceiling = Number('9'.repeat(digits));
  for (let n = start; n <= ceiling && numbers.length < count; n++) {
    if (!taken.has(String(n))) numbers.push(String(n));
  }
  if (numbers.length < count) {
    throw new HttpError(
      422,
      `Only ${numbers.length} free number(s) at or above ${start} before the range runs out. Pick a lower start, or a smaller batch.`,
    );
  }
  return numbers;
}

// -------------------------------------------------------------- readiness ---

/**
 * What is missing before a resource actually works.
 *
 * The same distinction the E911 and CNAM screens draw: a row that exists is
 * not a thing that functions, and the gap between them is invisible unless
 * something says so. A fax line with no number receives nothing; a web fax
 * with no delivery address answers the call, spends a minute receiving, and
 * throws the result away.
 */
export function gapsFor(resource) {
  const gaps = [];
  switch (resource.kind) {
    case 'fax_ata':
      if (!resource.device_id) gaps.push('no adapter registered');
      else if (!resource.fax_mode) gaps.push('fax mode not set -- T.38 or passthrough');
      if (!resource.did_e164) gaps.push('no number pointed at it');
      break;
    case 'web_fax':
      if (!resource.did_e164) gaps.push('no number pointed at it');
      if (!resource.deliver_to) gaps.push('nowhere to deliver received faxes');
      break;
    case 'virtual':
      // A virtual line that neither forwards nor takes messages rings out to
      // nothing, which is the one way to get this wrong.
      if (!resource.call_forward && !resource.mailbox) {
        gaps.push('neither forwards nor takes messages, so calls reach nothing');
      }
      break;
    case 'mailbox':
      if (!resource.email && !resource.extension_number) {
        gaps.push('no email and no line to dial, so nothing can reach it');
      }
      break;
  }
  return gaps;
}

// ----------------------------------------------------------------- listing ---

/**
 * Every resource on the account, in one shape.
 *
 * One list rather than four, because the question people arrive with is "what
 * else is on this account and is any of it broken", not "show me the fax
 * ATAs". The kind is a filter over it.
 */
export function listResources(tenantId) {
  const id = Number(tenantId);

  const faxLines = db
    .prepare(
      `SELECT f.*, d.e164 AS did_e164, e.number AS extension_number,
              dev.id AS device_id, dev.label AS device_label, dev.fax_mode, dev.status AS device_status
         FROM fax_lines f
         LEFT JOIN dids d       ON d.id = f.did_id
         LEFT JOIN extensions e ON e.id = f.extension_id
         LEFT JOIN devices dev  ON dev.extension_id = f.extension_id AND dev.kind = 'fax_ata'
        WHERE f.tenant_id = ?
        ORDER BY f.name, f.id`,
    )
    .all(id)
    .map((f) => ({
      kind: f.mode === 'ata' ? 'fax_ata' : 'web_fax',
      id: f.id,
      ref: `fax:${f.id}`,
      name: f.name || f.did_e164 || `Fax line ${f.id}`,
      status: f.status,
      did_e164: f.did_e164,
      extension_number: f.extension_number,
      deliver_to: f.deliver_to,
      header: f.header,
      device_id: f.device_id,
      device_label: f.device_label,
      fax_mode: f.fax_mode,
      created_at: f.created_at,
    }));

  const virtuals = db
    .prepare(
      `SELECT e.*, b.mailbox, b.email AS mailbox_email,
              (SELECT count(*) FROM devices d WHERE d.extension_id = e.id) AS device_count,
              (SELECT d.e164 FROM dids d
                WHERE d.tenant_id = e.tenant_id AND d.destination_type = 'extension'
                  AND d.destination_id = e.id LIMIT 1) AS did_e164
         FROM extensions e
         LEFT JOIN voicemail_boxes b ON b.extension_id = e.id AND b.status = 'active'
        WHERE e.tenant_id = ? AND e.kind = 'virtual'
        ORDER BY e.number`,
    )
    .all(id)
    .map((e) => ({
      kind: 'virtual',
      id: e.id,
      ref: `ext:${e.id}`,
      name: e.display_name,
      status: e.status,
      extension_number: e.number,
      did_e164: e.did_e164,
      call_forward: e.call_forward,
      mailbox: e.mailbox,
      email: e.mailbox_email,
      device_count: e.device_count,
      created_at: e.created_at,
    }));

  // Mailboxes nobody holds: either no line at all, or a line with no owner.
  // Both are the same thing to whoever has to maintain them -- there is no
  // person whose settings page they could live on.
  const mailboxes = db
    .prepare(
      `SELECT b.*, e.number AS extension_number, e.user_id, e.kind AS extension_kind
         FROM voicemail_boxes b
         LEFT JOIN extensions e ON e.id = b.extension_id
        WHERE b.tenant_id = ? AND b.status = 'active'
          AND (b.extension_id IS NULL OR e.user_id IS NULL)
        ORDER BY b.mailbox`,
    )
    .all(id)
    // A virtual line's own mailbox is already shown against that line; listing
    // it twice would make the account look like it has more than it does.
    .filter((b) => b.extension_kind !== 'virtual')
    .map((b) => ({
      kind: 'mailbox',
      id: b.id,
      ref: `vm:${b.id}`,
      name: b.name || `Mailbox ${b.mailbox}`,
      status: b.status,
      mailbox: b.mailbox,
      extension_number: b.extension_number,
      email: b.email,
      general: b.extension_id === null,
      created_at: b.created_at,
    }));

  const all = [...faxLines, ...virtuals, ...mailboxes].map((r) => ({ ...r, gaps: gapsFor(r) }));

  return {
    tenant_id: id,
    resources: all,
    counts: KINDS.reduce((acc, k) => ({ ...acc, [k]: all.filter((r) => r.kind === k).length }), {}),
    total: all.length,
    // The number worth putting on screen: configured and not working.
    incomplete: all.filter((r) => r.gaps.length).length,
  };
}

// ---------------------------------------------------------------- creation ---

const nextSipUsername = (tenantSlug, number) => `${tenantSlug}-${number}`;

/**
 * Creates a block of resources in one transaction.
 *
 * All or nothing on purpose. A partial bulk run is worse than a failed one:
 * it leaves somebody to work out which twenty of the forty exist, and the
 * numbering has already moved under them.
 */
export function createBulk(tenant, { kind, count, startNumber, prefix, deliverTo, faxMode, email }) {
  if (!KINDS.includes(kind)) throw new HttpError(422, `Unknown resource kind: ${kind}`);

  const made = db.transaction(() => {
    // A web fax needs no dialable number at all, so it does not take one.
    const needsNumber = kind !== 'web_fax';
    const numbers = needsNumber ? allocateNumbers(tenant.id, { from: startNumber, count }) : [];
    const rows = [];

    for (let i = 0; i < count; i++) {
      const n = numbers[i];
      const label = `${prefix || defaultPrefix(kind)} ${i + 1}`.trim();
      rows.push(createOne(tenant, kind, { number: n, label, deliverTo, faxMode, email }));
    }
    return rows;
  });

  return made();
}

const defaultPrefix = (kind) =>
  ({ fax_ata: 'Fax', virtual: 'Virtual', mailbox: 'Mailbox', web_fax: 'Web fax' })[kind] ?? 'Resource';

function createOne(tenant, kind, { number, label, deliverTo, faxMode, email }) {
  if (kind === 'mailbox') {
    // A general mailbox: no line, reached by a DID or by *98 from a handset.
    // Its number is still taken from the dialable space so it can be given a
    // line later without renumbering.
    const info = db
      .prepare(
        `INSERT INTO voicemail_boxes (tenant_id, extension_id, mailbox, name, pin, email)
         VALUES (?, NULL, ?, ?, ?, ?)`,
      )
      .run(tenant.id, number, label, randomPin(), email || '');
    return { kind, id: Number(info.lastInsertRowid), mailbox: number, name: label };
  }

  if (kind === 'web_fax') {
    const info = db
      .prepare(
        `INSERT INTO fax_lines (tenant_id, name, mode, deliver_to, header)
         VALUES (?, ?, 'web', ?, ?)`,
      )
      .run(tenant.id, label, deliverTo || '', tenant.name);
    return { kind, id: Number(info.lastInsertRowid), name: label };
  }

  // Both remaining kinds are a line, so the number has to be free of every
  // other thing that answers on a number.
  assertNumberFree(tenant.id, number);
  const extensionKind = kind === 'fax_ata' ? 'fax' : 'virtual';
  const ext = db
    .prepare(
      `INSERT INTO extensions (tenant_id, number, display_name, kind, voicemail_enabled)
       VALUES (?,?,?,?,?)`,
    )
    // A fax line has no use for voicemail: a caller who reaches it hears fax
    // tones, and a mailbox would collect a minute of them per call.
    .run(tenant.id, number, label, extensionKind, kind === 'fax_ata' ? 0 : 1)
    .lastInsertRowid;

  if (kind === 'fax_ata') {
    const username = nextSipUsername(tenant.slug, number);
    db.prepare(
      `INSERT INTO devices (tenant_id, extension_id, label, kind, sip_username, sip_password,
                            codecs, fax_mode)
       VALUES (?,?,?,?,?,?,?,?)`,
    ).run(
      tenant.id,
      ext,
      label,
      'fax_ata',
      username,
      encrypt(sipSecret()),
      // No Opus and no transcoding: fax does not survive a compressing codec,
      // and offering one is how a line that "sometimes works" is made.
      'ulaw,alaw',
      faxMode || 't38',
    );
    const line = { kind, id: Number(ext), number, name: label, sip_username: username };
    db.prepare(
      `INSERT INTO fax_lines (tenant_id, extension_id, name, mode, header) VALUES (?,?,?,'ata',?)`,
    ).run(tenant.id, ext, label, tenant.name);
    return line;
  }

  return { kind, id: Number(ext), number, name: label };
}

// crypto-backed; see randomPin() in lib/slug.js for why it matters.
const randomPin = () => pin(4);
