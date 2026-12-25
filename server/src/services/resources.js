import { db } from '../db/index.js';
import { encrypt } from '../lib/secrets.js';
import { HttpError } from '../lib/http.js';
import { randomPin as pin } from '../lib/slug.js';
import { assertNumberFree, assertNotServiceNumber } from '../lib/numbering.js';
import { serviceNumber } from '../lib/service-numbers.js';
import { sipSecret } from '../lib/slug.js';
import { PIN_DIGITS } from '../lib/pins.js';
import { normalizeMac } from '../lib/mac.js';
import { ensureBoxForExtension } from './voicemail.js';

/**
 * Resources: the things on an account that are not a person.
 *
 * A fax machine on an adapter, a paging horn in a warehouse, a number that
 * only forwards, a mailbox a department shares, a fax line with no hardware
 * at all. They are grouped because of what they have in common operationally
 * rather than technically: nobody owns them, so nobody notices when they
 * break, and there is no person's settings page they could live on.
 *
 * The kinds map onto tables that already existed, deliberately:
 *
 *   fax_ata  -- a device (kind fax_ata) on an extension (kind fax)
 *   paging   -- a device (kind paging) on an extension (kind paging)
 *   virtual  -- an extension (kind virtual) with no device, on purpose
 *   mailbox  -- a voicemail box no single person holds
 *   web_fax  -- a fax_lines row, no hardware
 *
 * Nothing here invents a parallel world: a virtual extension is an extension
 * and appears on the extensions screen too. What this adds is the *intent*,
 * which the database could not previously record -- and without it a line
 * with no handset is indistinguishable from a line somebody forgot to set up.
 *
 * Created one at a time. This used to be a bulk form, on the theory that a
 * practice moving in brings forty fax numbers rather than one -- but a block
 * of forty identical rows named "Fax 1".."Fax 40" is not forty configured fax
 * lines. Each still needs its own number, its own hardware and its own
 * delivery address afterwards, so the bulk run only moved the work rather
 * than doing it, and left forty rows that all looked finished.
 */

export const KINDS = ['fax_ata', 'paging', 'virtual', 'mailbox', 'web_fax'];

export const EXTENSION_KINDS = ['user', 'virtual', 'fax', 'paging'];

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

/** Everything already answering on a number in this tenant's dialable space. */
const numbersInUse = (tenantId) =>
  new Set(
    ['extensions', 'ring_groups', 'queues', 'ivrs', 'ai_receptionists'].flatMap((table) =>
      db.prepare(`SELECT number FROM ${table} WHERE tenant_id = ?`).all(Number(tenantId)).map((r) => r.number),
    ),
  );

/**
 * The first free number at or above `from`.
 *
 * Only a suggestion -- the form fills it in and whoever is typing can put
 * something else there. The number is checked again on the way in, because
 * between the suggestion and the save somebody else may have taken it.
 *
 * Asks every table that answers on a number rather than extensions alone, so
 * a suggestion cannot land on top of a queue or a menu.
 */
export function nextFreeNumber(tenantId, { from = 8000 } = {}) {
  const start = Number(from);
  if (!Number.isInteger(start) || start < 10) {
    throw new HttpError(422, 'Start from a real extension number, e.g. 8000');
  }
  const taken = numbersInUse(tenantId);
  // Bounded by the width of the number asked for: a suggestion that silently
  // grows from 8999 to 9000 has left the range the customer picked.
  const ceiling = Number('9'.repeat(String(start).length));
  for (let n = start; n <= ceiling; n++) {
    // Never one of the public's own numbers -- 911, 988, 711 and the rest of
    // lib/service-numbers.js. The save would refuse it, and a form that fills
    // in a number it is about to reject is worse than one that fills in none.
    if (serviceNumber(n)) continue;
    if (!taken.has(String(n))) return String(n);
  }
  return null;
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
    case 'paging':
      // No number pointed at it is normal here and not a gap: overhead paging
      // is usually dialled from inside, and a DID on the warehouse speakers is
      // the unusual choice rather than the expected one.
      if (!resource.device_id) gaps.push('no adapter registered');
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

  // Virtual lines and paging adapters are both an extension nobody holds, and
  // differ only in whether hardware answers it -- so they are read together
  // rather than by two near-identical queries that would drift apart.
  const lines = db
    .prepare(
      `SELECT e.*, b.mailbox, b.email AS mailbox_email,
              dev.id AS device_id, dev.label AS device_label,
              dev.vendor, dev.model, dev.mac_address, dev.status AS device_status,
              (SELECT count(*) FROM devices d WHERE d.extension_id = e.id AND d.kind != 'test_phone') AS device_count,
              (SELECT d.e164 FROM dids d
                WHERE d.tenant_id = e.tenant_id AND d.destination_type = 'extension'
                  AND d.destination_id = e.id LIMIT 1) AS did_e164
         FROM extensions e
         LEFT JOIN voicemail_boxes b ON b.extension_id = e.id AND b.status = 'active'
         LEFT JOIN devices dev       ON dev.extension_id = e.id AND dev.kind = 'paging'
        WHERE e.tenant_id = ? AND e.kind IN ('virtual', 'paging')
        ORDER BY e.number`,
    )
    .all(id)
    .map((e) => ({
      kind: e.kind,
      id: e.id,
      ref: `ext:${e.id}`,
      name: e.display_name,
      status: e.status,
      extension_number: e.number,
      did_e164: e.did_e164,
      call_forward: e.call_forward,
      mailbox: e.mailbox,
      email: e.mailbox_email,
      device_id: e.device_id,
      device_label: e.device_label,
      vendor: e.vendor,
      model: e.model,
      mac_address: e.mac_address,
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
    .filter((b) => b.extension_kind !== 'virtual' && b.extension_kind !== 'paging')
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

  const all = [...faxLines, ...lines, ...mailboxes].map((r) => ({ ...r, gaps: gapsFor(r) }));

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
 * Creates one resource, and points a number at it if one was chosen.
 *
 * In a transaction because a resource is rarely one row: a fax adapter is an
 * extension, a device and a fax_lines row, and a half-made one is worse than
 * none -- it appears on this screen looking configured while missing the part
 * that would let it answer.
 *
 * The DID is attached here rather than left to a second visit to the Phone
 * numbers screen. Pointing a number at a thing is what makes the thing
 * reachable, and every resource created without that step was a resource that
 * did not work yet.
 */
export function createResource(tenant, { kind, number, name, didId, faxMode, deliverTo, email, hardware }) {
  if (!KINDS.includes(kind)) throw new HttpError(422, `Unknown resource kind: ${kind}`);

  const label = (name || '').trim() || defaultName(kind);
  const made = db.transaction(() => {
    const row = createOne(tenant, kind, { number, label, deliverTo, faxMode, email, hardware });
    if (didId) attachDid(tenant, kind, row, didId);
    return row;
  });
  return made();
}

/**
 * Points one of the account's numbers at the thing just created.
 *
 * The two columns are set together, always. A DID whose destination_type says
 * 'fax' and whose destination_id is null routes a caller to nothing, and the
 * Phone numbers screen shows it as routed -- which is the failure that is
 * hardest to find, because the one screen that could explain it agrees the
 * number is fine.
 */
function attachDid(tenant, kind, row, didId) {
  const did = db
    .prepare(`SELECT * FROM dids WHERE id = ? AND tenant_id = ? AND status = 'active'`)
    .get(Number(didId), tenant.id);
  if (!did) throw new HttpError(422, 'That number is not an active number on this account');
  if (did.destination_type !== 'unrouted' && did.destination_id) {
    // A number answering in two places is a coin toss at call time, and the
    // caller gets whichever the dialplan reaches first.
    throw new HttpError(409, `${did.e164} already answers somewhere. Free it first, or pick another number.`);
  }

  // What the DID has to say to reach each kind. A web fax and an ATA fax line
  // are both fax_lines rows; the rest are reached through their extension.
  const target =
    kind === 'web_fax' || kind === 'fax_ata'
      ? { type: 'fax', id: row.fax_line_id }
      : kind === 'mailbox'
        ? { type: 'voicemail', id: row.id }
        : { type: 'extension', id: row.id };

  db.prepare('UPDATE dids SET destination_type = ?, destination_id = ? WHERE id = ?')
    .run(target.type, target.id, did.id);
  row.did_e164 = did.e164;
  return row;
}

const defaultName = (kind) =>
  ({
    fax_ata: 'Fax line',
    paging: 'Paging adapter',
    virtual: 'Virtual extension',
    mailbox: 'Mailbox',
    web_fax: 'Web fax',
  })[kind] ?? 'Resource';

function createOne(tenant, kind, { number, label, deliverTo, faxMode, email, hardware }) {
  if (kind === 'mailbox') {
    // A general mailbox: no line, reached by a DID or by *98 from a handset.
    // Its number is still taken from the dialable space so it can be given a
    // line later without renumbering.
    //
    // Which is why it may not be one of the public's numbers either: a
    // mailbox numbered 988 could never be given that line.
    assertNotServiceNumber(number);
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
    const id = Number(info.lastInsertRowid);
    return { kind, id, fax_line_id: id, name: label };
  }

  // Everything left is a line, so the number has to be free of every other
  // thing that answers on a number.
  assertNumberFree(tenant.id, number);
  const extensionKind = { fax_ata: 'fax', paging: 'paging' }[kind] ?? 'virtual';
  const ext = Number(
    db
      .prepare(
        `INSERT INTO extensions (tenant_id, number, display_name, kind, voicemail_enabled)
         VALUES (?,?,?,?,?)`,
      )
      // A fax line has no use for voicemail: a caller who reaches it hears fax
      // tones, and a mailbox would collect a minute of them per call. Nor does
      // a paging adapter -- it answers instantly, so nothing ever rings out to
      // a mailbox, and one would only collect whatever the room was saying.
      .run(tenant.id, number, label, extensionKind, kind === 'virtual' ? 1 : 0)
      .lastInsertRowid,
  );

  // A virtual line ships with voicemail on, so its mailbox exists from the
  // first call rather than after the next restart's sweep. Until somebody
  // points the line somewhere, taking a message is what it does -- strictly
  // better than ringing out to nothing.
  if (kind === 'virtual') {
    ensureBoxForExtension(db.prepare('SELECT * FROM extensions WHERE id = ?').get(ext));
    return { kind, id: ext, number, name: label };
  }

  if (kind === 'fax_ata' || kind === 'paging') {
    const deviceKind = kind === 'fax_ata' ? 'fax_ata' : 'paging';
    const username = nextSipUsername(tenant.slug, number);
    const made = db.prepare(
      `INSERT INTO devices (tenant_id, extension_id, label, kind, vendor, model, mac_address,
                            sip_username, sip_password, codecs, fax_mode)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      tenant.id,
      ext,
      label,
      deviceKind,
      hardware?.vendor ?? '',
      hardware?.model ?? '',
      normalizeMac(hardware?.macAddress),
      username,
      encrypt(sipSecret()),
      // No Opus and no transcoding, for both. Fax does not survive a
      // compressing codec, and a paging adapter drives an amplifier -- what
      // comes out of a ceiling speaker is the codec's artefacts at volume.
      'ulaw,alaw',
      kind === 'fax_ata' ? faxMode || 't38' : '',
    );
    // Carried out so the caller can tell the vendor's cloud about it. Not done
    // here: this runs inside a transaction, and a handset must not be
    // registered against a row that a later failure rolls back -- the cloud
    // would go on pointing that MAC at an account with nothing in it.
    const line = {
      kind, id: ext, number, name: label, sip_username: username,
      device_id: Number(made.lastInsertRowid),
    };

    if (kind === 'fax_ata') {
      line.fax_line_id = Number(
        db
          .prepare(
            `INSERT INTO fax_lines (tenant_id, extension_id, name, mode, header) VALUES (?,?,?,'ata',?)`,
          )
          .run(tenant.id, ext, label, tenant.name).lastInsertRowid,
      );
    }
    return line;
  }

  return { kind, id: ext, number, name: label };
}

// crypto-backed; see randomPin() in lib/slug.js for why it matters.
const randomPin = () => pin(PIN_DIGITS);
