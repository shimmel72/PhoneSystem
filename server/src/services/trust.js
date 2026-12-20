import { db } from '../db/index.js';
import { HttpError } from '../lib/http.js';
import { encrypt, decrypt } from '../lib/secrets.js';
import { platformSetting } from '../lib/platform-settings.js';
import { presentedBy } from './caller-id.js';

/**
 * Who placed a call, and who may: the platform's half of robocall
 * mitigation.
 *
 * Three things live here, and they belong together because a carrier asks
 * about all three at once when a traceback request arrives:
 *
 *   - the do-not-originate list: numbers no call leaving this platform may
 *     present, enforced in the switch (services/asterisk.js, dnoCheck);
 *   - the know-your-customer record on each account: who the business is
 *     and which member of staff checked it;
 *   - the traceback search: one call, found by number and time across every
 *     account, with the account and the phone that placed it.
 *
 * docs/stir-shaken.md and docs/traceback-runbook.md say how these are used.
 */

// ------------------------------------------------------------ numbers ---

/**
 * A number as the switch presents it, or '' when it is not a number.
 *
 * Ten digits are a North American number and get +1; eleven starting with 1
 * are the same; anything else of 8-15 digits is taken as already
 * international. Punctuation, spaces and a leading + are ignored, so a list
 * pasted from a spreadsheet or a PDF reads the same as one typed by hand.
 */
export function normalizeNumber(input) {
  const digits = String(input ?? '').replace(/\D/g, '');
  if (digits.length === 10 && /^[2-9]/.test(digits)) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1') && /^1[2-9]/.test(digits)) return `+${digits}`;
  if (digits.length >= 8 && digits.length <= 15 && !digits.startsWith('1')) return `+${digits}`;
  return '';
}

/** The last ten digits, which is how a number is matched however it was written down. */
const tail10 = (e164) => String(e164 ?? '').replace(/\D/g, '').slice(-10);

// ------------------------------------------------- do not originate ---

export function listDno({ search = '' } = {}) {
  const like = `%${String(search).replace(/\D/g, '')}%`;
  return db
    .prepare(
      `SELECT * FROM dno_numbers
        WHERE ? = '%%' OR replace(e164, '+', '') LIKE ?
        ORDER BY created_at DESC, id DESC`,
    )
    .all(like, like);
}

/** Every number on the list, for the switch. */
export function dnoNumbers() {
  try {
    return db.prepare('SELECT e164 FROM dno_numbers ORDER BY e164').all().map((r) => r.e164);
  } catch {
    return [];
  }
}

export function isDno(number) {
  const e164 = normalizeNumber(number);
  return Boolean(e164 && db.prepare('SELECT 1 FROM dno_numbers WHERE e164 = ?').get(e164));
}

export function addDno({ number, reason = '', source = 'staff', by = '' }) {
  const e164 = normalizeNumber(number);
  if (!e164) throw new HttpError(422, `"${String(number).slice(0, 30)}" is not a phone number. Enter ten digits, or + and the country code.`);
  const existing = db.prepare('SELECT * FROM dno_numbers WHERE e164 = ?').get(e164);
  if (existing) return { row: existing, added: false };
  const id = db
    .prepare('INSERT INTO dno_numbers (e164, reason, source, created_by) VALUES (?, ?, ?, ?)')
    .run(e164, String(reason).slice(0, 200), String(source).slice(0, 80) || 'staff', by).lastInsertRowid;
  return { row: db.prepare('SELECT * FROM dno_numbers WHERE id = ?').get(id), added: true };
}

/**
 * Many numbers at once, from a pasted list or a CSV file: one number per
 * line, optionally followed by a comma and a reason. Lines that are not
 * numbers are reported back rather than guessed at.
 */
export function importDno({ text, source = 'import', by = '' }) {
  const lines = String(text ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length > 20000) throw new HttpError(413, 'That list is over 20,000 lines. Split it and import each part.');
  let added = 0;
  let already = 0;
  const invalid = [];
  const insert = db.transaction(() => {
    for (const line of lines) {
      const [first, ...rest] = line.split(',');
      const e164 = normalizeNumber(first);
      if (!e164) {
        // A header row is not worth reporting as a mistake.
        if (!/number|phone|tn|e164/i.test(first)) invalid.push(line.slice(0, 60));
        continue;
      }
      const result = db
        .prepare('INSERT OR IGNORE INTO dno_numbers (e164, reason, source, created_by) VALUES (?, ?, ?, ?)')
        .run(e164, rest.join(',').trim().replace(/^"|"$/g, '').slice(0, 200), String(source).slice(0, 80) || 'import', by);
      if (result.changes) added++;
      else already++;
    }
  });
  insert();
  return { added, already, invalid: invalid.slice(0, 50), invalid_count: invalid.length };
}

export function removeDno(id) {
  const row = db.prepare('SELECT * FROM dno_numbers WHERE id = ?').get(id);
  if (!row) throw new HttpError(404, 'That number is not on the do-not-originate list');
  db.prepare('DELETE FROM dno_numbers WHERE id = ?').run(id);
  return row;
}

// ----------------------------------------------- know your customer ---

export const ID_TYPES = ['ein', 'state_registration', 'sole_proprietor', 'other'];

const EMPTY_KYC = Object.freeze({
  business_name: '',
  id_type: '',
  id_last4: '',
  contact_name: '',
  contact_email: '',
  contact_phone: '',
  notes: '',
  verified_by: '',
  verified_at: null,
  updated_by: '',
  updated_at: null,
});

/**
 * The record as the portal shows it. The identifier itself never leaves the
 * server: its last four digits are enough to check it against a document,
 * and a screen or an export that carried it whole would be one more place
 * for a tax id to leak from.
 */
export function kycFor(tenantId) {
  const row = db.prepare('SELECT * FROM tenant_kyc WHERE tenant_id = ?').get(tenantId);
  if (!row) return { tenant_id: tenantId, ...EMPTY_KYC, has_id: false, verified: false };
  const { id_value, ...rest } = row;
  return { ...rest, has_id: Boolean(id_value), verified: Boolean(row.verified_at) };
}

/**
 * Saves what staff typed. `id_value` is written only when something was
 * typed in it, so saving the form again without retyping the identifier
 * keeps the one on file.
 *
 * Changing who the business is -- its name or its identifier -- after it was
 * verified takes the verification away: what was checked is no longer what
 * is on file.
 */
export function saveKyc(tenantId, body, by) {
  const before = db.prepare('SELECT * FROM tenant_kyc WHERE tenant_id = ?').get(tenantId);
  const next = {
    business_name: body.business_name ?? before?.business_name ?? '',
    id_type: body.id_type ?? before?.id_type ?? '',
    contact_name: body.contact_name ?? before?.contact_name ?? '',
    contact_email: body.contact_email ?? before?.contact_email ?? '',
    contact_phone: body.contact_phone ?? before?.contact_phone ?? '',
    notes: body.notes ?? before?.notes ?? '',
    id_value: before?.id_value ?? '',
    id_last4: before?.id_last4 ?? '',
  };
  let idChanged = false;
  if (body.id_value) {
    const typed = String(body.id_value).trim();
    const previous = before?.id_value ? decrypt(before.id_value) : '';
    idChanged = typed !== previous;
    next.id_value = encrypt(typed);
    next.id_last4 = typed.replace(/[^0-9A-Za-z]/g, '').slice(-4);
  }
  const nameChanged = Boolean(before) && next.business_name !== before.business_name;
  const unverified = Boolean(before?.verified_at) && (idChanged || nameChanged);

  db.prepare(
    `INSERT INTO tenant_kyc (tenant_id, business_name, id_type, id_value, id_last4, contact_name,
                             contact_email, contact_phone, notes, updated_by, updated_at)
     VALUES (@tenant_id, @business_name, @id_type, @id_value, @id_last4, @contact_name,
             @contact_email, @contact_phone, @notes, @by, datetime('now'))
     ON CONFLICT(tenant_id) DO UPDATE SET
       business_name = excluded.business_name, id_type = excluded.id_type,
       id_value = excluded.id_value, id_last4 = excluded.id_last4,
       contact_name = excluded.contact_name, contact_email = excluded.contact_email,
       contact_phone = excluded.contact_phone, notes = excluded.notes,
       updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
  ).run({ tenant_id: tenantId, ...next, by });
  if (unverified) {
    db.prepare(`UPDATE tenant_kyc SET verified_by = '', verified_at = NULL WHERE tenant_id = ?`).run(tenantId);
  }
  return { kyc: kycFor(tenantId), unverified };
}

/** Marks the record checked, or takes that back. */
export function setKycVerified(tenantId, verified, by) {
  const row = db.prepare('SELECT * FROM tenant_kyc WHERE tenant_id = ?').get(tenantId);
  if (verified) {
    if (!row || !row.business_name || !row.id_value || !row.contact_name) {
      throw new HttpError(
        422,
        'Record the business name, its identifier and a contact before marking the account verified.',
      );
    }
    db.prepare(`UPDATE tenant_kyc SET verified_by = ?, verified_at = datetime('now') WHERE tenant_id = ?`).run(by, tenantId);
  } else if (row) {
    db.prepare(`UPDATE tenant_kyc SET verified_by = '', verified_at = NULL WHERE tenant_id = ?`).run(tenantId);
  }
  return kycFor(tenantId);
}

export function kycVerified(tenantId) {
  try {
    return Boolean(db.prepare('SELECT verified_at FROM tenant_kyc WHERE tenant_id = ?').get(tenantId)?.verified_at);
  } catch {
    return false;
  }
}

/**
 * Whether this account's international calling is held until it is
 * verified.
 *
 * Only when the operator has turned the hold on, and only for accounts
 * created since: an account that was already dialling abroad when the
 * setting went on keeps doing so. Read while the dialplan is generated, so
 * it never throws -- a failure reads as "not held", which is how every
 * account behaved before this existed.
 */
export function internationalHeld(tenant) {
  try {
    const since = platformSetting('kyc_hold_international_since');
    if (!since || !tenant?.id) return false;
    const created = String(tenant.created_at ?? '');
    if (!created || created < since) return false;
    return !kycVerified(tenant.id);
  } catch {
    return false;
  }
}

// ------------------------------------------------------- traceback ---

/**
 * Calls matching a traceback request, across every account.
 *
 * A request names a calling number, usually a called number, and a time.
 * The calling number is matched three ways, because what the carrier saw is
 * not always what the call record holds: the record's source and caller id
 * (which carry the presented number on calls that came in, and on some
 * switches on calls that went out), and every line of every account whose
 * caller-ID settings present that number today -- which is how an outbound
 * call recorded under its extension number is still found. The last kind is
 * marked, because it reads today's settings, not those at the time.
 *
 * Times are the switch's, as stored (UTC on a standard install).
 */
export function traceback({ number = '', called = '', from, to, limit = 500 }) {
  const calling = tail10(number);
  const dialled = tail10(called);
  if (!calling && !dialled) throw new HttpError(422, 'Enter the calling number, the called number, or both.');
  if (!from || !to) throw new HttpError(422, 'Enter the start and end of the time to search.');

  // Lines that present the calling number today, account by account.
  const presenting = new Map();
  if (calling) {
    const owners = db
      .prepare(
        `SELECT DISTINCT t.* FROM dids d JOIN tenants t ON t.id = d.tenant_id
          WHERE replace(d.e164, '+', '') LIKE ?`,
      )
      .all(`%${calling}`);
    for (const t of owners) {
      const lines = db.prepare('SELECT * FROM extensions WHERE tenant_id = ?').all(t.id);
      const set = new Set(lines.filter((e) => tail10(presentedBy(e, t).e164) === calling).map((e) => e.number));
      if (set.size) presenting.set(t.id, set);
    }
  }

  const rows = db
    .prepare(
      `SELECT c.id, c.tenant_id, c.uniqueid, c.calldate, c.clid, c.src, c.dst, c.direction,
              c.channel, c.disposition, c.duration, c.billsec, c.line_extension,
              t.name AS tenant_name, t.status AS tenant_status, t.reseller_id,
              r.name AS reseller_name
         FROM cdrs c
         JOIN tenants t ON t.id = c.tenant_id
         LEFT JOIN resellers r ON r.id = t.reseller_id
        WHERE c.calldate >= ? AND c.calldate <= ?
        ORDER BY c.calldate, c.id
        LIMIT 50000`,
    )
    .all(from, to);

  const digits = (s) => String(s ?? '').replace(/\D/g, '');
  const found = [];
  for (const c of rows) {
    let how = '';
    if (calling) {
      if (digits(c.src).endsWith(calling) || digits(c.clid).endsWith(calling)) how = 'caller id on the record';
      else if (
        c.direction === 'outbound' &&
        presenting.get(c.tenant_id)?.has(c.line_extension || c.src)
      ) {
        how = "the line presents this number (today's settings)";
      }
      if (!how) continue;
    }
    if (dialled && !digits(c.dst).endsWith(dialled)) continue;
    found.push({ ...c, matched_by: how || 'called number' });
    if (found.length >= limit) break;
  }

  // Which phone: the device whose SIP name the channel carries.
  const device = db.prepare(
    `SELECT d.id, d.label, d.sip_username, d.kind, d.mac_address AS mac, d.status, e.number AS extension,
            coalesce(e.display_name, '') AS line_name
       FROM devices d LEFT JOIN extensions e ON e.id = d.extension_id
      WHERE d.tenant_id = ? AND d.sip_username = ?`,
  );
  const kyc = new Map();
  return found.map((c) => {
    const m = /^PJSIP\/(.+)-[0-9a-f]+$/i.exec(String(c.channel ?? ''));
    const dev = m ? device.get(c.tenant_id, m[1]) : null;
    if (!kyc.has(c.tenant_id)) kyc.set(c.tenant_id, kycFor(c.tenant_id));
    const k = kyc.get(c.tenant_id);
    return {
      ...c,
      device: dev ?? null,
      kyc: {
        business_name: k.business_name,
        contact_name: k.contact_name,
        contact_email: k.contact_email,
        contact_phone: k.contact_phone,
        verified: k.verified,
        verified_at: k.verified_at,
        verified_by: k.verified_by,
      },
    };
  });
}

export const TRACEBACK_COLUMNS = [
  ['calldate', 'Call time (UTC)'],
  ['direction', 'Direction'],
  ['src', 'Source'],
  ['clid', 'Caller ID'],
  ['dst', 'Destination'],
  ['disposition', 'Result'],
  ['duration', 'Duration (s)'],
  ['matched_by', 'Matched by'],
  ['tenant_id', 'Account id'],
  ['tenant_name', 'Account'],
  ['reseller_name', 'Reseller'],
  ['kyc_business', 'Business on file'],
  ['kyc_contact', 'Contact'],
  ['kyc_verified', 'Verified'],
  ['device_label', 'Device'],
  ['device_sip', 'Device SIP name'],
  ['device_mac', 'Device MAC'],
  ['extension', 'Line'],
  ['channel', 'Channel'],
  ['uniqueid', 'Call id'],
];

/** One flat row per call, for the CSV. */
export function tracebackRow(c) {
  return {
    ...c,
    kyc_business: c.kyc.business_name,
    kyc_contact: [c.kyc.contact_name, c.kyc.contact_email, c.kyc.contact_phone].filter(Boolean).join(' / '),
    kyc_verified: c.kyc.verified ? `yes, ${c.kyc.verified_at} by ${c.kyc.verified_by}` : 'no',
    device_label: c.device?.label ?? '',
    device_sip: c.device?.sip_username ?? '',
    device_mac: c.device?.mac ?? '',
    extension: c.device?.extension ?? c.line_extension ?? '',
  };
}
